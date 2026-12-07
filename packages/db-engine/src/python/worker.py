#!/usr/bin/env python3
"""
search-docs LanceDB JSON-RPC Worker
標準入出力を介してTypeScriptと通信するPythonワーカー
"""

import os
import sys
import io
import json
import traceback
import uuid
import gc
import time
import threading
import copy
from typing import Any, Dict, Optional, List, Tuple
from datetime import datetime, timedelta, timezone
import pyarrow as pa
import pandas as pd
import numpy as np
from pathlib import Path
from lancedb_utils import connect_lancedb, is_lance_not_found, read_table_with_retry

# パフォーマンス監視用
try:
    import psutil
    PSUTIL_AVAILABLE = True
except ImportError:
    PSUTIL_AVAILABLE = False
    sys.stderr.write("[WARNING] psutil not available, performance logging disabled\n")

# スレッド数を制限（メモリ使用量削減）
# PyTorch/Transformers/NumPyのスレッドプールを制限
os.environ['OMP_NUM_THREADS'] = '4'
os.environ['MKL_NUM_THREADS'] = '4'
os.environ['NUMEXPR_NUM_THREADS'] = '4'
os.environ['OPENBLAS_NUM_THREADS'] = '4'

# TOKENIZERS_PARALLELISMの設定を確認（メモリリーク対策）
tokenizers_parallelism = os.getenv('TOKENIZERS_PARALLELISM', 'not set')
sys.stderr.write(f"[DBEngine] TOKENIZERS_PARALLELISM={tokenizers_parallelism}\n")

# PyArrowメモリプールを system (malloc) に変更
# mimalloc/jemallocはoverallocationでメモリを多く保持する傾向がある
pa.set_memory_pool(pa.system_memory_pool())

# 埋め込みモデルをインポート
from embedding import create_embedding_model, EMBEDDING_PROVIDERS
# スキーマ定義をインポート
from schemas import (
    get_sections_schema,
    get_index_requests_schema,
    get_writer_heartbeat_schema,
    SECTIONS_TABLE,
    INDEX_REQUESTS_TABLE,
    WRITER_HEARTBEAT_TABLE,
    ALL_TABLES,
    validate_section,
    validate_index_request
)
# ユーティリティをインポート
from utils.token_utils import estimate_tokens, estimate_total_tokens
from utils.batch_utils import create_token_aware_batches, get_batch_stats
from utils.section_filter import filter_sections_by_token_limit, get_texts_to_encode


def _escape_sql(value: str) -> str:
    """SQLリテラル用にシングルクォートをエスケープ"""
    return value.replace("'", "''")


def _escape_like(value: str) -> str:
    """LIKE句用にメタ文字とシングルクォートをエスケープ"""
    escaped = value.replace("'", "''")
    escaped = escaped.replace("%", "\\%")
    escaped = escaped.replace("_", "\\_")
    return escaped


def _is_compatible_field_type(table_name: str, field_name: str, actual_type, expected_type) -> bool:
    if actual_type == expected_type:
        return True
    if table_name == WRITER_HEARTBEAT_TABLE and field_name == "updated_at":
        # LanceDB promotes UTC-aware heartbeat values from timestamp[ms] to timestamp[us, tz=UTC].
        return (
            pa.types.is_timestamp(actual_type)
            and actual_type.unit in ("ms", "us")
            and actual_type.tz in (None, "UTC")
        )
    return False


class PerformanceLogger:
    """パフォーマンスログを定期的に出力するクラス"""

    def __init__(self, interval: float = 1.0):
        """
        Args:
            interval: ログ出力間隔（秒）
        """
        self.interval = interval
        self.start_time = time.time()
        self.running = False
        self.thread = None
        self.process = psutil.Process() if PSUTIL_AVAILABLE else None

        # メソッド呼び出しカウンタ
        self.method_calls = {
            'add_sections': 0,
            'search': 0,
            'get_stats': 0,
            'find_index_requests': 0,
            'create_index_request': 0,
            'update_index_request': 0,
        }

        # リクエスト状態（外部から更新される）
        self.requests_completed = 0
        self.requests_processing = 0
        self.requests_pending = 0

    def increment_call(self, method_name: str):
        """メソッド呼び出しをカウント"""
        if method_name in self.method_calls:
            self.method_calls[method_name] += 1

    def start(self):
        """ロギングを開始"""
        if not PSUTIL_AVAILABLE:
            return

        self.running = True
        self.thread = threading.Thread(target=self._log_loop, daemon=True)
        self.thread.start()
        sys.stderr.write("[PerformanceLogger] Started\n")
        sys.stderr.flush()

    def stop(self):
        """ロギングを停止"""
        self.running = False
        if self.thread:
            self.thread.join(timeout=2.0)

    def _log_loop(self):
        """ログ出力ループ"""
        while self.running:
            try:
                self._output_log()
            except Exception as e:
                sys.stderr.write(f"[PerformanceLogger] Error: {e}\n")
                sys.stderr.flush()
            time.sleep(self.interval)

    def _output_log(self):
        """パフォーマンスログを出力"""
        if not self.process:
            return

        try:
            mem_info = self.process.memory_info()
            thread_count = self.process.num_threads()
            elapsed = time.time() - self.start_time

            log_data = {
                'type': 'performance',
                'timestamp': time.time(),
                'elapsed': round(elapsed, 2),
                'threads': thread_count,
                'rss_mb': round(mem_info.rss / 1024 / 1024, 2),
                'vms_mb': round(mem_info.vms / 1024 / 1024, 2),
                'method_calls': self.method_calls.copy(),
                'requests': {
                    'completed': self.requests_completed,
                    'processing': self.requests_processing,
                    'pending': self.requests_pending,
                }
            }

            # stderrにJSON形式で出力
            json_str = json.dumps(log_data)
            sys.stderr.write(f"{json_str}\n")
            sys.stderr.flush()

        except Exception as e:
            sys.stderr.write(f"[PerformanceLogger] Failed to output log: {e}\n")
            sys.stderr.flush()


def _safe_timestamp(value) -> Optional[str]:
    """pandas Timestamp/NaT を安全にISO文字列またはNoneに変換"""
    if value is None or (isinstance(value, float) and np.isnan(value)):
        return None
    if pd.isna(value):
        return None
    try:
        return value.isoformat()
    except (AttributeError, ValueError):
        return None


def _json_default(obj):
    """json.dumpsのdefaultハンドラ: pandas/numpy型をJSON互換に変換"""
    try:
        if pd.isna(obj):
            return None
    except (TypeError, ValueError):
        pass
    if isinstance(obj, (pd.Timestamp, datetime)):
        return obj.isoformat()
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.floating):
        return None if np.isnan(obj) else float(obj)
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def _sanitize_for_json(obj):
    """レスポンスオブジェクトからNaN/NaTを再帰的にNoneに変換"""
    if isinstance(obj, dict):
        return {k: _sanitize_for_json(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_for_json(v) for v in obj]
    if isinstance(obj, float) and np.isnan(obj):
        return None
    try:
        if pd.isna(obj):
            return None
    except (TypeError, ValueError):
        pass
    return obj


def _safe_value(value) -> Any:
    """pandas NaN/NaT を安全にNoneに変換"""
    if value is None:
        return None
    if isinstance(value, float) and np.isnan(value):
        return None
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    return value


def _search_section_key(result: Dict[str, Any]):
    """検索結果の論理 section key。識別情報が足りない行は物理 ID で扱う。"""
    document_path = result.get("document_path")
    document_hash = result.get("document_hash")
    section_number = result.get("section_number")
    heading = result.get("heading")
    depth = result.get("depth")
    content = result.get("content")
    start_line = result.get("start_line")
    end_line = result.get("end_line")
    if (
        isinstance(document_path, str)
        and isinstance(document_hash, str)
        and (section_number is None or (
            isinstance(section_number, (list, tuple))
            and all(isinstance(number, int) for number in section_number)
        ))
        and isinstance(heading, str)
        and isinstance(depth, int)
        and isinstance(content, str)
        and isinstance(start_line, int)
        and isinstance(end_line, int)
    ):
        number_key = tuple(section_number) if section_number is not None else None
        return (
            "section", document_path, document_hash, number_key,
            heading, depth, start_line, end_line, content,
        )

    row_id = result.get("id")
    if row_id is not None:
        return ("row", row_id)
    return ("row-object", id(result))


class SearchDocsWorker:
    def __init__(self, db_path: str = "./.search-docs/index", read_only: bool = False):
        """search-docs LanceDBワーカーの初期化"""
        db_path_object = Path(db_path)
        try:
            self._storage_was_nonempty = any(db_path_object.iterdir())
        except FileNotFoundError:
            self._storage_was_nonempty = False
        if read_only:
            if db_path_object.is_symlink() or not db_path_object.is_dir():
                raise RuntimeError(f'Read-only index is not a regular directory: {db_path}')
        else:
            db_path_object.mkdir(parents=True, exist_ok=True)
        self.db_path = db_path
        self.read_only = read_only
        self.db = connect_lancedb(db_path)
        self._prepared_identity = None
        self._prepared_model_result = None

        # Embedding URLを取得（initModel()でサーバに接続）
        self.embedding_url = self._get_embedding_url()
        self.embedding_model = None  # initModel()で作成
        self.vector_dimension = None  # initModel()で/healthから取得
        # init_tables()はvector_dimension確定後（initModel()内）で実行

        # 設定値を取得
        self.max_batch_tokens = self._get_max_batch_tokens()

        # テーブルハンドルのキャッシュ（メモリリーク対策）
        # 参考: https://lancedb.github.io/lancedb/python/python/
        # "table = db.open_table() should be called once and used for all subsequent table operations"
        self._sections_table = None
        self._index_requests_table = None

        # メモリ管理用カウンタ
        self._add_count = 0  # add_sections()の呼び出し回数

        # optimize呼び出し頻度管理
        self._write_counts = {
            "sections": 0,
            "index_requests": 0,
            WRITER_HEARTBEAT_TABLE: 0,
        }

        # パフォーマンスロガー
        self.perf_logger = PerformanceLogger(interval=1.0)
        self.perf_logger.start()

        mode = "READ-ONLY" if self.read_only else "READ-WRITE"
        sys.stderr.write(
            f"[Worker] Running in {mode} mode (read_consistency_interval=5s)\n"
        )
        sys.stderr.flush()

    def log_thread_info(self, label: str):
        """スレッド情報をログ出力（デバッグ用）"""
        # DEBUGモードでのみ有効
        if not os.getenv('DEBUG'):
            return

        threads = threading.enumerate()
        sys.stderr.write(f"[ThreadDump] {label}\n")
        sys.stderr.write(f"  Active threads: {len(threads)}\n")

        # スレッド名でグループ化してカウント
        thread_types = {}
        for t in threads:
            # スレッド名のプレフィックスを取得（数字の前まで）
            name_prefix = ''.join(c for c in t.name if not c.isdigit()).rstrip('-_')
            if not name_prefix:
                name_prefix = t.name
            thread_types[name_prefix] = thread_types.get(name_prefix, 0) + 1

        # グループ化されたスレッド数を出力
        for name, count in sorted(thread_types.items()):
            sys.stderr.write(f"    {name}: {count}\n")

        sys.stderr.flush()

    def _get_embedding_url(self) -> str:
        """Embedding URLを取得（CLI引数 > 環境変数 > デフォルト）"""
        for arg in sys.argv[1:]:
            if arg.startswith('--embedding-url='):
                return arg.split('=', 1)[1]
        env_url = os.environ.get('EMBEDDING_URL')
        if env_url:
            return env_url
        return 'http://localhost:8080'

    @staticmethod
    def _get_db_path() -> str:
        """コマンドライン引数からdb_pathを取得

        Returns:
            db_path文字列
        """
        for arg in sys.argv[1:]:
            if arg.startswith('--db-path='):
                return arg.split('=', 1)[1]
        # デフォルト値
        return "./.search-docs/index"

    @staticmethod
    def _is_read_only() -> bool:
        """コマンドライン引数からread_onlyを取得

        Returns:
            read_onlyフラグ
        """
        return '--read-only' in sys.argv[1:]

    @staticmethod
    def _get_max_batch_tokens() -> int:
        """コマンドライン引数からmax_batch_tokensを取得

        Returns:
            max_batch_tokens整数
        """
        for arg in sys.argv[1:]:
            if arg.startswith('--max-batch-tokens='):
                try:
                    return int(arg.split('=', 1)[1])
                except ValueError:
                    pass
        # デフォルト値
        return 4000

    def init_tables(self):
        """必要なテーブルを初期化"""
        try:
            existing_tables = self.db.table_names()

            # Sections テーブル
            if SECTIONS_TABLE not in existing_tables:
                try:
                    self.db.create_table(SECTIONS_TABLE, schema=get_sections_schema(self.vector_dimension))
                except ValueError as e:
                    if "already exists" not in str(e):
                        raise
                    sys.stderr.write(f"Warning: Table {SECTIONS_TABLE} already exists, skipping creation\n")
                    sys.stderr.flush()

            # IndexRequests テーブル
            if INDEX_REQUESTS_TABLE not in existing_tables:
                try:
                    self.db.create_table(INDEX_REQUESTS_TABLE, schema=get_index_requests_schema())
                except ValueError as e:
                    if "already exists" not in str(e):
                        raise
                    sys.stderr.write(f"Warning: Table {INDEX_REQUESTS_TABLE} already exists, skipping creation\n")
                    sys.stderr.flush()

            # WriterHeartbeat テーブル
            if WRITER_HEARTBEAT_TABLE not in existing_tables:
                try:
                    self.db.create_table(WRITER_HEARTBEAT_TABLE, schema=get_writer_heartbeat_schema())
                except ValueError as e:
                    if "already exists" not in str(e):
                        raise
                    sys.stderr.write(f"Warning: Table {WRITER_HEARTBEAT_TABLE} already exists, skipping creation\n")
                    sys.stderr.flush()

            # IndexRequestsテーブルのインデックスを作成
            try:
                # 既存のインデックスを確認
                existing_indices = self._read_table(
                    INDEX_REQUESTS_TABLE, lambda table: table.list_indices()
                )
                sys.stderr.write(f"[IndexCheck] Existing indices on {INDEX_REQUESTS_TABLE}: {existing_indices}\n")
                sys.stderr.flush()

                # Phase 1推奨インデックス: status (BITMAP)
                has_status_index = any(
                    hasattr(idx, 'columns') and idx.columns == ['status']
                    for idx in existing_indices
                )

                if not has_status_index:
                    sys.stderr.write(f"[IndexCheck] Creating BITMAP index on status column...\n")
                    sys.stderr.flush()
                    try:
                        self._get_index_requests_table().create_scalar_index("status", index_type="BITMAP")
                        self._read_table(
                            INDEX_REQUESTS_TABLE,
                            lambda table: table.wait_for_index(
                                ["status_idx"], timeout=timedelta(seconds=60)
                            ),
                        )
                        sys.stderr.write(f"[IndexCheck] BITMAP index on status created and ready\n")
                        sys.stderr.flush()
                    except Exception as idx_error:
                        if is_lance_not_found(idx_error):
                            raise
                        sys.stderr.write(f"[IndexCheck] Error creating status index: {idx_error}\n")
                        sys.stderr.flush()
                else:
                    sys.stderr.write(f"[IndexCheck] Status index already exists\n")
                    sys.stderr.flush()

                # Phase 1推奨インデックス: document_path (BTREE)
                has_document_path_index = any(
                    hasattr(idx, 'columns') and idx.columns == ['document_path']
                    for idx in existing_indices
                )

                if not has_document_path_index:
                    sys.stderr.write(f"[IndexCheck] Creating BTREE index on document_path column...\n")
                    sys.stderr.flush()
                    try:
                        self._get_index_requests_table().create_scalar_index("document_path", index_type="BTREE")
                        self._read_table(
                            INDEX_REQUESTS_TABLE,
                            lambda table: table.wait_for_index(
                                ["document_path_idx"], timeout=timedelta(seconds=60)
                            ),
                        )
                        sys.stderr.write(f"[IndexCheck] BTREE index on document_path created and ready\n")
                        sys.stderr.flush()
                    except Exception as idx_error:
                        if is_lance_not_found(idx_error):
                            raise
                        sys.stderr.write(f"[IndexCheck] Error creating document_path index: {idx_error}\n")
                        sys.stderr.flush()
                else:
                    sys.stderr.write(f"[IndexCheck] document_path index already exists\n")
                    sys.stderr.flush()

                # Phase 1推奨インデックス: document_hash (BTREE)
                has_document_hash_index = any(
                    hasattr(idx, 'columns') and idx.columns == ['document_hash']
                    for idx in existing_indices
                )

                if not has_document_hash_index:
                    sys.stderr.write(f"[IndexCheck] Creating BTREE index on document_hash column...\n")
                    sys.stderr.flush()
                    try:
                        self._get_index_requests_table().create_scalar_index("document_hash", index_type="BTREE")
                        self._read_table(
                            INDEX_REQUESTS_TABLE,
                            lambda table: table.wait_for_index(
                                ["document_hash_idx"], timeout=timedelta(seconds=60)
                            ),
                        )
                        sys.stderr.write(f"[IndexCheck] BTREE index on document_hash created and ready\n")
                        sys.stderr.flush()
                    except Exception as idx_error:
                        if is_lance_not_found(idx_error):
                            raise
                        sys.stderr.write(f"[IndexCheck] Error creating document_hash index: {idx_error}\n")
                        sys.stderr.flush()
                else:
                    sys.stderr.write(f"[IndexCheck] document_hash index already exists\n")
                    sys.stderr.flush()

            except Exception as e:
                if is_lance_not_found(e):
                    raise
                sys.stderr.write(f"[IndexCheck] Warning: Error while managing index_requests indices: {e}\n")
                sys.stderr.flush()

            # Sectionsテーブルのインデックスを作成
            try:
                # 既存のインデックスを確認
                existing_indices = self._read_table(
                    SECTIONS_TABLE, lambda table: table.list_indices()
                )
                sys.stderr.write(f"[IndexCheck] Existing indices on {SECTIONS_TABLE}: {existing_indices}\n")
                sys.stderr.flush()

                # Phase 1推奨インデックス: document_path (BTREE)
                has_document_path_index = any(
                    hasattr(idx, 'columns') and idx.columns == ['document_path']
                    for idx in existing_indices
                )

                if not has_document_path_index:
                    sys.stderr.write(f"[IndexCheck] Creating BTREE index on document_path column...\n")
                    sys.stderr.flush()
                    try:
                        self._get_sections_table().create_scalar_index("document_path", index_type="BTREE")
                        self._read_table(
                            SECTIONS_TABLE,
                            lambda table: table.wait_for_index(
                                ["document_path_idx"], timeout=timedelta(seconds=60)
                            ),
                        )
                        sys.stderr.write(f"[IndexCheck] BTREE index on document_path created and ready\n")
                        sys.stderr.flush()
                    except Exception as idx_error:
                        if is_lance_not_found(idx_error):
                            raise
                        sys.stderr.write(f"[IndexCheck] Error creating document_path index: {idx_error}\n")
                        sys.stderr.flush()
                else:
                    sys.stderr.write(f"[IndexCheck] document_path index already exists\n")
                    sys.stderr.flush()

                # Phase 1推奨インデックス: is_dirty (BITMAP)
                has_is_dirty_index = any(
                    hasattr(idx, 'columns') and idx.columns == ['is_dirty']
                    for idx in existing_indices
                )

                if not has_is_dirty_index:
                    sys.stderr.write(f"[IndexCheck] Creating BITMAP index on is_dirty column...\n")
                    sys.stderr.flush()
                    try:
                        self._get_sections_table().create_scalar_index("is_dirty", index_type="BITMAP")
                        self._read_table(
                            SECTIONS_TABLE,
                            lambda table: table.wait_for_index(
                                ["is_dirty_idx"], timeout=timedelta(seconds=60)
                            ),
                        )
                        sys.stderr.write(f"[IndexCheck] BITMAP index on is_dirty created and ready\n")
                        sys.stderr.flush()
                    except Exception as idx_error:
                        if is_lance_not_found(idx_error):
                            raise
                        sys.stderr.write(f"[IndexCheck] Error creating is_dirty index: {idx_error}\n")
                        sys.stderr.flush()
                else:
                    sys.stderr.write(f"[IndexCheck] is_dirty index already exists\n")
                    sys.stderr.flush()

                # document_hash (BTREE) - findSectionsByPathAndHash()の高速化
                has_document_hash_index = any(
                    hasattr(idx, 'columns') and idx.columns == ['document_hash']
                    for idx in existing_indices
                )

                if not has_document_hash_index:
                    sys.stderr.write(f"[IndexCheck] Creating BTREE index on document_hash column...\n")
                    sys.stderr.flush()
                    try:
                        self._get_sections_table().create_scalar_index("document_hash", index_type="BTREE")
                        self._read_table(
                            SECTIONS_TABLE,
                            lambda table: table.wait_for_index(
                                ["document_hash_idx"], timeout=timedelta(seconds=60)
                            ),
                        )
                        sys.stderr.write(f"[IndexCheck] BTREE index on document_hash created and ready\n")
                        sys.stderr.flush()
                    except Exception as idx_error:
                        if is_lance_not_found(idx_error):
                            raise
                        sys.stderr.write(f"[IndexCheck] Error creating document_hash index: {idx_error}\n")
                        sys.stderr.flush()
                else:
                    sys.stderr.write(f"[IndexCheck] document_hash index already exists\n")
                    sys.stderr.flush()

            except Exception as e:
                if is_lance_not_found(e):
                    raise
                sys.stderr.write(f"[IndexCheck] Warning: Error while managing sections indices: {e}\n")
                sys.stderr.flush()

        except Exception as e:
            sys.stderr.write(f"Error initializing tables: {str(e)}\n")
            sys.stderr.write(f"Traceback: {traceback.format_exc()}\n")
            sys.stderr.flush()
            raise

    OPTIMIZE_INTERVAL = 20
    # heartbeat は 20 秒間隔で更新されるため、約 10 分ごとに最適化する
    HEARTBEAT_OPTIMIZE_INTERVAL = 30
    CLEANUP_OLDER_THAN = timedelta(minutes=10)
    # 複数プロセスの同時 overwrite は通常の競合として短時間だけ再試行する
    HEARTBEAT_MAX_RETRIES = 4
    HEARTBEAT_RETRY_BASE_DELAY_SECONDS = 0.05
    HEARTBEAT_RETRY_MAX_DELAY_SECONDS = 0.2

    def _maybe_optimize(self, table, table_name: str) -> None:
        """テーブルごとの書き込み回数に応じて最適化する"""
        self._write_counts[table_name] = self._write_counts.get(table_name, 0) + 1
        interval = (
            self.HEARTBEAT_OPTIMIZE_INTERVAL
            if table_name == WRITER_HEARTBEAT_TABLE
            else self.OPTIMIZE_INTERVAL
        )
        if self._write_counts[table_name] % interval == 0:
            try:
                table.optimize(cleanup_older_than=self.CLEANUP_OLDER_THAN)
            except Exception as e:
                sys.stderr.write(f"[Optimize] Warning: {table_name} optimize failed: {e}\n")
                sys.stderr.flush()

    @staticmethod
    def _is_retryable_commit_conflict(error: Exception) -> bool:
        """LanceDB が再試行を指示する overwrite 競合か判定する"""
        message = str(error)
        return "Retryable commit conflict" in message or "Please retry" in message

    def _add_heartbeat_with_retry(self, table, row: Dict[str, Any]) -> None:
        """heartbeat の overwrite を一時的な commit 競合だけ再試行する"""
        total_attempts = self.HEARTBEAT_MAX_RETRIES + 1

        for attempt in range(total_attempts):
            try:
                table.add([row], mode='overwrite')
                return
            except Exception as error:
                is_last_attempt = attempt == self.HEARTBEAT_MAX_RETRIES
                if not self._is_retryable_commit_conflict(error) or is_last_attempt:
                    raise

                delay = min(
                    self.HEARTBEAT_RETRY_BASE_DELAY_SECONDS * (2 ** attempt),
                    self.HEARTBEAT_RETRY_MAX_DELAY_SECONDS,
                )
                if os.getenv('DEBUG'):
                    sys.stderr.write(
                        f"[Heartbeat] Retryable commit conflict; retrying in {delay:.3f}s "
                        f"({attempt + 1}/{self.HEARTBEAT_MAX_RETRIES})\n"
                    )
                    sys.stderr.flush()
                time.sleep(delay)

    def _get_sections_table(self):
        """SECTIONSテーブルを取得（キャッシュ付き）

        メモリリーク対策: open_table()を毎回呼ぶと、各インスタンスが
        独自のindex/metadataキャッシュを持ち、メモリを消費する。
        一度開いたテーブルを再利用することで、キャッシュを共有し、
        メモリ使用量を削減する。

        Returns:
            SECTIONSテーブルのハンドル
        """
        if self._sections_table is None:
            self._sections_table = self.db.open_table(SECTIONS_TABLE)
        return self._sections_table

    def _get_index_requests_table(self):
        """INDEX_REQUESTSテーブルを取得（キャッシュ付き）

        Returns:
            INDEX_REQUESTSテーブルのハンドル
        """
        if self._index_requests_table is None:
            self._index_requests_table = self.db.open_table(INDEX_REQUESTS_TABLE)
        return self._index_requests_table

    def _read_table(self, table_name: str, operation):
        """キャッシュ済みテーブルから読み取り、Not found 時だけ一度開き直す。"""
        if table_name == SECTIONS_TABLE:
            table = self._sections_table
        elif table_name == INDEX_REQUESTS_TABLE:
            table = self._index_requests_table
        else:
            table = None

        def cache_table(current_table):
            if table_name == SECTIONS_TABLE:
                self._sections_table = current_table
            elif table_name == INDEX_REQUESTS_TABLE:
                self._index_requests_table = current_table

        return read_table_with_retry(
            self.db,
            table_name,
            operation,
            table=table,
            on_table_change=cache_table,
        )

    def format_section(self, section: Dict[str, Any]) -> Dict[str, Any]:
        """LanceDBのセクションデータをJSON-serializable形式に変換

        Args:
            section: LanceDBから取得した生のセクションデータ

        Returns:
            JSON-serializable形式のセクションデータ（snake_case - TypeScript側で変換される）
        """
        # datetimeをISO文字列に変換
        created_at = section.get("created_at")
        updated_at = section.get("updated_at")

        return {
            "id": section["id"],
            "document_path": section["document_path"],
            "heading": section["heading"],
            "depth": section["depth"],
            "content": section["content"],
            "token_count": section["token_count"],
            "parent_id": section.get("parent_id"),
            "order": section["order"],
            "is_dirty": section["is_dirty"],
            "document_hash": section["document_hash"],
            "created_at": created_at.isoformat() if isinstance(created_at, datetime) else created_at,
            "updated_at": updated_at.isoformat() if isinstance(updated_at, datetime) else updated_at,
            "summary": section.get("summary"),
            "document_summary": section.get("document_summary"),
            "start_line": section.get("start_line"),
            "end_line": section.get("end_line"),
            "section_number": section.get("section_number"),
        }

    def handle_request(self, request: Dict[str, Any]) -> Dict[str, Any]:
        """JSON-RPCリクエストを処理"""
        method = request.get("method")
        params = request.get("params", {})
        request_id = request.get("id")

        try:
            # メソッド呼び出しをカウント（主要メソッドのみ）
            method_map = {
                'addSections': 'add_sections',
                'search': 'search',
                'getStats': 'get_stats',
                'findIndexRequests': 'find_index_requests',
                'countIndexRequests': 'count_index_requests',
                'createIndexRequest': 'create_index_request',
                'updateIndexRequest': 'update_index_request',
            }
            if method in method_map:
                self.perf_logger.increment_call(method_map[method])

            if method == "ping":
                result = self.ping()
            elif method == "preflightModel":
                if 'snapshot' in params:
                    result = self.preflight_snapshot(params['snapshot'])
                else:
                    result = self.preflight_model(identity_only=params.get('identityOnly') is True,
                                                  expected_identity=params.get('expectedIdentity'))
            elif method == "verifyInitialization":
                result = self.verify_initialization()
            elif method == "initModel":
                result = self.init_model(reuse_prepared=params.get('reusePrepared') is True)
            elif method == "addSections":
                result = self.add_sections(params)
            elif method == "search":
                result = self.search(params)
            elif method == "getSectionsByPath":
                result = self.get_sections_by_path(params)
            elif method == "getSectionById":
                result = self.get_section_by_id(params)
            elif method == "deleteSectionsByPath":
                result = self.delete_sections_by_path(params)
            elif method == "findSectionsByPathAndHash":
                result = self.find_sections_by_path_and_hash(params)
            elif method == "deleteSectionsByPathExceptHash":
                result = self.delete_sections_by_path_except_hash(params)
            elif method == "markDirty":
                result = self.mark_dirty(params)
            elif method == "getDirtySections":
                result = self.get_dirty_sections(params)
            elif method == "getStats":
                result = self.get_stats()
            # IndexRequest操作
            elif method == "createIndexRequest":
                result = self.create_index_request(params)
            elif method == "findIndexRequests":
                result = self.find_index_requests(params)
            elif method == "countIndexRequests":
                result = self.count_index_requests(params)
            elif method == "updateIndexRequest":
                result = self.update_index_request(params)
            elif method == "updateManyIndexRequests":
                result = self.update_many_index_requests(params)
            elif method == "skipCapturedIndexRequests":
                result = self.skip_captured_index_requests(params)
            elif method == "getIndexedPaths":
                result = self.get_indexed_paths()
            elif method == "getPathsWithStatus":
                result = self.get_paths_with_status(params)
            elif method == "claimWriter":
                result = self.claim_writer(params)
            elif method == "updateHeartbeat":
                result = self.update_heartbeat(params)
            elif method == "getWriterHeartbeat":
                result = self.get_writer_heartbeat()
            elif method == "releaseWriter":
                result = self.release_writer(params)
            elif method == "repairTables":
                result = self.repair_tables()
            elif method == "probeRepairTable":
                result = self.probe_repair_table(params)
            elif method == "recreateRepairTable":
                result = self.recreate_repair_table(params)
            elif method == "checkRepairDimension":
                result = self.check_repair_dimension(params)
            else:
                return {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "error": {
                        "code": -32601,
                        "message": f"Method not found: {method}"
                    }
                }

            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": result
            }

        except Exception as e:
            error_message = str(e)
            error_trace = traceback.format_exc()
            sys.stderr.write(f"Error in {method}: {error_message}\n")
            sys.stderr.write(f"Traceback: {error_trace}\n")
            sys.stderr.flush()

            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {
                    "code": -32603,
                    "message": error_message,
                    "data": error_trace
                }
            }

    def ping(self) -> Dict[str, str]:
        """接続確認"""
        return {"status": "ok"}

    def init_model(self, reuse_prepared: bool = False) -> Dict[str, Any]:
        """設定された provider の初期化処理を選択する。"""
        if reuse_prepared and self._prepared_identity is None:
            raise RuntimeError('Prepared embedding identity is required')
        if not reuse_prepared:
            provider = os.environ.get('SEARCH_DOCS_EMBEDDING_PROVIDER', '')
            if provider not in EMBEDDING_PROVIDERS:
                raise RuntimeError(f'Unknown embedding provider: {provider}')
            EMBEDDING_PROVIDERS[provider](self, prepare_only=True)
        identity = self._prepared_identity
        if identity is None:
            raise RuntimeError('Embedding model identity could not be prepared')
        self._check_embedding_identity(identity['provider'], identity['model'], identity['digest'])
        if not self.read_only:
            self.init_tables()
        return self._prepared_model_result

    def preflight_snapshot(self, snapshot) -> Dict[str, Any]:
        """検証済み snapshot と現設定から adapter を構築し、通信せず DB を検査する。"""
        if (not isinstance(snapshot, dict) or set(snapshot) != {'provider', 'model', 'digest', 'dimension'}
                or not all(isinstance(snapshot.get(k), str) for k in ('provider', 'model', 'digest'))
                or not snapshot['model'] or type(snapshot.get('dimension')) is not int or snapshot['dimension'] <= 0):
            raise RuntimeError('Invalid prepared embedding identity')
        provider = os.environ.get('SEARCH_DOCS_EMBEDDING_PROVIDER', '')
        configured_dim = next((int(arg.split('=', 1)[1]) for arg in sys.argv[1:]
                               if arg.startswith('--embedding-dimension=')), None)
        # builtin の従来仕様は /health の次元を設定値より優先する。
        if snapshot['provider'] != 'builtin' and configured_dim is not None and snapshot['dimension'] != configured_dim:
            raise RuntimeError('Prepared embedding identity does not match configuration')
        if provider == 'openai-compatible':
            self._preflight_identity_only = True
            try:
                EMBEDDING_PROVIDERS[provider](self, prepare_only=True)
            finally:
                self._preflight_identity_only = False
            if self._prepared_identity != snapshot:
                raise RuntimeError('Prepared embedding identity does not match configuration')
        else:
            from embedding import create_embedding_model
            if provider not in ('', 'builtin', 'ollama-compat'):
                raise RuntimeError('Prepared embedding identity does not match configuration')
            if snapshot['provider'] == 'builtin' and provider in ('', 'builtin') and snapshot['digest'] == '':
                pass
            elif snapshot['provider'] == 'ollama' and provider in ('', 'ollama-compat'):
                requested = os.environ.get('SEARCH_DOCS_EMBEDDING_MODEL') or os.environ.get('EMBEDDING_MODEL')
                tag = requested if requested and ':' in requested else f'{requested}:latest'
                if not requested or snapshot['model'] not in (requested, tag) or not snapshot['digest']:
                    raise RuntimeError('Prepared embedding identity does not match configuration')
            else:
                raise RuntimeError('Prepared embedding identity does not match configuration')
            self.vector_dimension = snapshot['dimension']
            self.embedding_model = create_embedding_model(self.embedding_url, self.vector_dimension, model=snapshot['model'])
            if snapshot['provider'] == 'ollama':
                self.embedding_model.model_digest = snapshot['digest']
            self._prepared_identity = dict(snapshot)
            self._prepared_model_result = {'success': True, 'model_name': snapshot['model'], 'dimension': snapshot['dimension']}
        return self._diagnose_prepared_model()

    def preflight_model(self, identity_only: bool = False, expected_identity=None) -> Dict[str, Any]:
        """embedding 設定と既存 DB を、書き込みなしで検査する。"""
        provider = os.environ.get('SEARCH_DOCS_EMBEDDING_PROVIDER', '')
        if provider not in EMBEDDING_PROVIDERS:
            raise RuntimeError(f'Unknown embedding provider: {provider}')
        self._preflight_identity_only = identity_only
        try:
            EMBEDDING_PROVIDERS[provider](self, prepare_only=True)
        finally:
            self._preflight_identity_only = False
        if expected_identity is not None and self._prepared_identity != expected_identity:
            raise RuntimeError('Embedding endpoint identity changed since preparation; reconnect after checking configuration')
        return self._diagnose_prepared_model()

    def verify_initialization(self) -> Dict[str, Any]:
        """現在の worker で必須 table / schema / identity を非変更で再確認する。"""
        if self._prepared_identity is None:
            raise RuntimeError('Prepared embedding identity is required for verification')
        result = self._diagnose_prepared_model()
        if not result['coreReady'] or result['requiresInitialization']:
            raise RuntimeError('DB 初期化後の必須 table / schema / identity 検証に失敗しました')
        return result

    def _init_legacy_model(self, prepare_only: bool = False) -> Dict[str, Any]:
        import urllib.request as _urllib_request
        import urllib.error as _urllib_error

        self.embedding_model = None
        # /health を試す（自前サーバ）
        health_url = f"{self.embedding_url.rstrip('/')}/health"
        model_name = 'unknown'
        model_digest = ''
        provider = 'builtin'
        configured_dimension = next(
            (int(arg.split('=', 1)[1]) for arg in sys.argv[1:]
             if arg.startswith('--embedding-dimension=')), 256
        )
        self.vector_dimension = configured_dimension
        try:
            if os.environ.get('SEARCH_DOCS_EMBEDDING_PROVIDER') == 'ollama-compat':
                raise _urllib_error.HTTPError(health_url, 404, 'explicit Ollama', None, None)
            req = _urllib_request.Request(health_url, method='GET')
            with _urllib_request.urlopen(req, timeout=5) as response:
                data = json.loads(response.read().decode('utf-8'))
                model_name = data.get('model', 'unknown')
                server_dim = data.get('vectorDimension')
                if server_dim:
                    self.vector_dimension = server_dim

            sys.stderr.write(
                f"[InitModel] Connected to embedding server at {self.embedding_url}\n"
                f"  Model: {model_name}, Dimension: {self.vector_dimension}\n"
            )
        except _urllib_error.HTTPError as exc:
            if exc.code != 404:
                raise
            provider = 'ollama'
            requested_model = os.environ.get('SEARCH_DOCS_EMBEDDING_MODEL') or os.environ.get('EMBEDDING_MODEL')
            if not requested_model:
                raise RuntimeError('Ollama requires an explicit EMBEDDING_MODEL')
            with _urllib_request.urlopen(f"{self.embedding_url.rstrip('/')}/api/tags", timeout=5) as response:
                models = json.loads(response.read().decode('utf-8')).get('models', [])
            requested_tag = requested_model if ':' in requested_model else f'{requested_model}:latest'
            matches = [item for item in models if item.get('name') in (requested_model, requested_tag)]
            if len(matches) != 1 or not matches[0].get('digest'):
                raise RuntimeError(f'Ollama model {requested_model!r} is unavailable or has no digest')
            model_name = matches[0]['name']
            model_digest = matches[0]['digest']
        sys.stderr.flush()

        embedding_model = create_embedding_model(
            self.embedding_url, self.vector_dimension, model=model_name
        )
        if provider == 'ollama':
            embedding_model.model_digest = model_digest
            if not getattr(self, '_preflight_identity_only', False):
                vector = embedding_model.encode('search-docs readiness probe', self.vector_dimension)
                if (len(vector) != self.vector_dimension or
                        not all(np.isfinite(value) for value in vector)):
                    raise RuntimeError(f'Invalid embedding for {model_name}: expected {self.vector_dimension} finite values')
        self.embedding_model = embedding_model
        self._prepared_identity = {
            'provider': provider, 'model': model_name, 'digest': model_digest,
            'dimension': self.vector_dimension,
        }
        self._prepared_model_result = {
            "success": True, "model_name": model_name, "dimension": self.vector_dimension,
        }
        if not prepare_only:
            self._check_embedding_identity(provider, model_name, model_digest)
            if not self.read_only:
                self.init_tables()
        return self._prepared_model_result

    def _diagnose_prepared_model(self) -> Dict[str, Any]:
        if self._prepared_identity is None or self._prepared_model_result is None:
            raise RuntimeError('Embedding model identity has not been prepared')

        try:
            tables = set(self.db.table_names())
        except Exception as error:
            raise RuntimeError(f'Database state is UNKNOWN; explicit recovery is required: {error}') from error

        if not tables:
            if self._storage_was_nonempty:
                raise RuntimeError(
                    'Database state is UNKNOWN: existing storage has no recognizable tables; '
                    'explicit recovery is required'
                )
            return {
                **self._prepared_model_result,
                'coreReady': False,
                'requiresInitialization': True,
            }

        if 'embedding_identity' not in tables:
            raise RuntimeError(
                'Database state is UNKNOWN: embedding identity is missing from a non-empty database; '
                'explicit recovery is required'
            )
        missing = sorted(set(ALL_TABLES) - tables)
        if missing:
            raise RuntimeError(
                f'Database state is UNKNOWN: required tables are missing ({", ".join(missing)}); '
                'explicit recovery is required'
            )

        try:
            identity_table = self.db.open_table('embedding_identity')
            identity_schema = identity_table.schema
            rows = identity_table.to_arrow().to_pylist()
            expected_identity = self._prepared_identity
            expected_identity_types = {
                'provider': pa.string(),
                'model': pa.string(),
                'digest': pa.string(),
                'dimension': pa.int64(),
            }
            if (
                [field.name for field in identity_schema] != ['provider', 'model', 'digest', 'dimension']
                or len(rows) != 1
                or rows[0] != expected_identity
            ):
                raise RuntimeError('embedding identity is malformed or differs from the configured model')
            for name, expected_type in expected_identity_types.items():
                if identity_schema.field(name).type != expected_type:
                    raise RuntimeError(f'embedding_identity.{name} has an incompatible schema')

            expected_schemas = {
                SECTIONS_TABLE: get_sections_schema(self.vector_dimension),
                INDEX_REQUESTS_TABLE: get_index_requests_schema(),
                WRITER_HEARTBEAT_TABLE: get_writer_heartbeat_schema(),
            }
            for table_name, expected_schema in expected_schemas.items():
                actual_schema = self.db.open_table(table_name).schema
                for expected_field in expected_schema:
                    try:
                        actual_field = actual_schema.field(expected_field.name)
                    except KeyError as error:
                        raise RuntimeError(f'{table_name} schema is missing {expected_field.name}') from error
                    if not _is_compatible_field_type(
                        table_name,
                        expected_field.name,
                        actual_field.type,
                        expected_field.type,
                    ):
                        raise RuntimeError(f'{table_name}.{expected_field.name} has an incompatible schema')
        except Exception as error:
            raise RuntimeError(
                f'Database state is UNKNOWN: required schema or identity could not be verified; '
                f'explicit recovery is required ({error})'
            ) from error

        return {
            **self._prepared_model_result,
            'coreReady': True,
            'requiresInitialization': False,
        }

    def _check_embedding_identity(self, provider: str, model: str, digest: str) -> None:
        """モデル変更による異なるベクトル空間の混在を防ぐ。"""
        name = 'embedding_identity'
        tables = self.db.table_names()
        identity = {
            'provider': provider, 'model': model, 'digest': digest,
            'dimension': self.vector_dimension,
        }
        if name not in tables:
            if tables or self._storage_was_nonempty:
                raise RuntimeError(
                    'Database state is UNKNOWN: embedding identity is missing from non-empty storage; '
                    'explicit recovery is required'
                )
            if self.read_only:
                raise RuntimeError('Database state is UNKNOWN: embedding identity is missing')
            try:
                self.db.create_table(name, data=[identity])
            except ValueError:
                # 別プロセスが作成した場合は、その勝者の identity を照合する。
                if name not in self.db.table_names():
                    raise
            else:
                return
        rows = self.db.open_table(name).to_arrow().to_pylist()
        if len(rows) != 1 or rows[0] != identity:
            raise RuntimeError(
                'Database state is UNKNOWN: embedding provider, model, endpoint or dimension differs; '
                'stop all servers and explicitly recover the index'
            )

    def _create_token_aware_batches(
        self,
        texts: List[str],
        indices: List[int]
    ) -> Tuple[List[Tuple[List[str], List[int]]], List[int]]:
        """
        トークン量を考慮してバッチを分割し、大きすぎるセクションをスキップ

        Args:
            texts: エンコードするテキストのリスト
            indices: 各テキストに対応するインデックス

        Returns:
            (batches, skipped_indices)のタプル
            - batches: (texts, indices)のタプルのリスト
            - skipped_indices: スキップされたセクションのインデックスリスト
        """
        max_tokens = self.max_batch_tokens

        # デバッグログ: 関数が呼ばれたことを確認
        estimated_total_tokens = estimate_total_tokens(texts)
        sys.stderr.write(f"[TokenBatch] Processing {len(texts)} texts, ~{estimated_total_tokens} tokens (max: {max_tokens})\n")
        sys.stderr.flush()

        # 大きすぎるセクションをフィルタリング
        filtered_texts = []
        filtered_indices = []
        skipped_indices = []

        for text, idx in zip(texts, indices):
            token_count = estimate_tokens(text)
            if token_count > max_tokens:
                skipped_indices.append(idx)
                sys.stderr.write(f"[TokenBatch] SKIP: Section too large (~{token_count} tokens > {max_tokens}), index={idx}\n")
                sys.stderr.flush()
            else:
                filtered_texts.append(text)
                filtered_indices.append(idx)

        # スキップした件数を報告
        if skipped_indices:
            sys.stderr.write(f"[TokenBatch] Skipped {len(skipped_indices)} sections (too large)\n")
            sys.stderr.flush()

        # バッチ分割（スキップ後のテキストのみ）
        if not filtered_texts:
            return ([], skipped_indices)

        batches = create_token_aware_batches(filtered_texts, filtered_indices, max_tokens)

        # バッチ分割のログ出力（デバッグ用）
        if len(batches) > 1:
            stats = get_batch_stats(batches)
            sys.stderr.write(f"[TokenBatch] Split into {stats['num_batches']} batches (total texts: {stats['total_texts']})\n")
            for batch_info in stats['batches_info']:
                sys.stderr.write(
                    f"[TokenBatch]   Batch {batch_info['batch_num']}: "
                    f"{batch_info['num_texts']} texts, ~{batch_info['estimated_tokens']} tokens\n"
                )
            sys.stderr.flush()

        return (batches, skipped_indices)

    def _normalize_section_data(self, section: Dict[str, Any]) -> None:
        """セクションデータの正規化（in-place）"""
        # タイムスタンプをPandas Timestampに変換
        section["created_at"] = pd.Timestamp(section["created_at"]).floor('ms')
        section["updated_at"] = pd.Timestamp(section["updated_at"]).floor('ms')

        # Task 14: 行番号フィールドをnp.int32に変換
        if "start_line" in section and section["start_line"] is not None:
            section["start_line"] = np.int32(section["start_line"])
        if "end_line" in section and section["end_line"] is not None:
            section["end_line"] = np.int32(section["end_line"])

        # section_numberを明示的にnp.int32に変換（JavaScriptのnumberはPython int64として扱われるため）
        if "section_number" in section and section["section_number"] is not None:
            # np.int32のままにする（PyArrowがint32として認識できるように）
            section["section_number"] = [np.int32(n) for n in section["section_number"]]

    def add_sections(self, params: Dict[str, Any]) -> Dict[str, int]:
        """複数のセクションを追加"""
        sections = params.get("sections")
        if not sections:
            raise ValueError("sections parameter is required")

        # スレッド情報（処理前）
        self.log_thread_info(f"BEFORE add_sections (call #{self._add_count + 1})")

        # モデル初期化チェック
        if self.embedding_model is None:
            raise RuntimeError("Embedding model not initialized. Call initModel() first.")

        # セクションをバリデーション
        for section in sections:
            validate_section(section)

        # 有効なセクションからベクトル化が必要なテキストを抽出
        texts_to_encode, indices_to_encode = get_texts_to_encode(sections)

        # トークン量ベースのバッチ分割でベクトル化（スキップ処理も含む）
        if texts_to_encode:
            # トークン数でバッチを分割し、大きすぎるセクションはスキップ
            batches, skipped_indices = self._create_token_aware_batches(texts_to_encode, indices_to_encode)

            if skipped_indices and params.get("rejectSkipped"):
                raise ValueError(f"Embedding skipped for {len(skipped_indices)} oversized section(s)")

            # バッチ処理でベクトル化
            for batch_texts, batch_indices in batches:
                vectors = self.embedding_model.encode(batch_texts, self.vector_dimension)
                if params.get("rejectSkipped") and len(vectors) != len(batch_indices):
                    raise ValueError("Embedding server returned an unexpected number of vectors")
                if params.get("rejectSkipped") and any(
                    len(vector) != self.vector_dimension or
                    not np.all(np.isfinite(vector)) or
                    not np.any(vector)
                    for vector in vectors
                ):
                    raise ValueError("Embedding server returned an invalid or zero vector")
                for idx, vector in zip(batch_indices, vectors):
                    sections[idx]["vector"] = vector

                # バッチごとにGC（大きなベクトルオブジェクトを即座に解放）
                gc.collect()

            # スキップされたセクションの処理
            if skipped_indices:
                for idx in skipped_indices:
                    section = sections[idx]
                    heading = section.get("heading", "(no heading)")
                    token_count = section.get("token_count", 0)
                    sys.stderr.write(
                        f"[SKIP] Section skipped (too large): '{heading}' "
                        f"({token_count} tokens > {self.max_batch_tokens})\n"
                    )
                    # 空のベクトルを設定（検索には使われないが、スキーマの整合性を保つ）
                    sections[idx]["vector"] = np.zeros(self.vector_dimension, dtype=np.float32)
                sys.stderr.flush()

        # データ正規化
        for section in sections:
            self._normalize_section_data(section)

        # スレッド情報（table.add前）
        self.log_thread_info("BEFORE table.add()")

        # table.add実行
        table = self._get_sections_table()
        table.add(sections)
        self._maybe_optimize(table,"sections")

        # スレッド情報（table.add後）
        self.log_thread_info("AFTER table.add()")

        # メモリリーク対策: GCを明示的に実行（1ファイルごと）
        # LanceDB内部の一時オブジェクトを解放
        # 世代2（最古の世代）までスキャンして完全にGC
        count = len(sections)
        gc.collect(2)

        # 呼び出し回数をカウント
        self._add_count += 1

        # 100回ごとにcompact実行（断片化防止）
        if self._add_count % 100 == 0:
            try:
                sys.stderr.write(f"Compacting table (add_count={self._add_count})...\n")
                sys.stderr.flush()
                table.optimize.compact_files()
                gc.collect(2)  # compact後もGC（全世代）
                sys.stderr.write(f"Compaction completed\n")
                sys.stderr.flush()
            except Exception as e:
                sys.stderr.write(f"Warning: Compaction failed: {e}\n")
                sys.stderr.flush()

        # スレッド情報（処理後）
        self.log_thread_info(f"AFTER add_sections (call #{self._add_count})")

        return {"count": count}

    def search(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """セクションを検索"""
        query = params.get("query")
        limit = params.get("limit", 10)
        depth = params.get("depth")
        include_clean_only = params.get("includeCleanOnly", False)
        include_paths = params.get("includePaths", [])
        exclude_paths = params.get("excludePaths", [])

        if not query:
            raise ValueError("query parameter is required")

        # モデル初期化チェック
        if self.embedding_model is None:
            raise RuntimeError("Embedding model not initialized. Call initModel() first.")

        # クエリをベクトル化
        query_vector = self.embedding_model.encode(query, self.vector_dimension)

        # 検索
        # フィルタ適用
        filters = []
        if depth is not None:
            filters.append(f"depth <= {depth}")

        if include_clean_only:
            filters.append("is_dirty = false")

        if include_paths:
            # パス包含フィルタ（前方一致、OR形式）
            # 例: document_path LIKE 'docs/%' OR document_path LIKE 'README.md%'
            path_conditions = [f"document_path LIKE '{_escape_like(path)}%'" for path in include_paths]
            filters.append(f"({' OR '.join(path_conditions)})")

        if exclude_paths:
            # パス除外フィルタ（前方一致、AND形式）
            # 例: document_path NOT LIKE 'docs/internal/%' AND document_path NOT LIKE 'temp/%'
            for path in exclude_paths:
                filters.append(f"document_path NOT LIKE '{_escape_like(path)}%'")

        if limit <= 0:
            return {"results": [], "total": 0}

        def execute_search(table):
            has_vector_index = any(
                "vector" in index.columns for index in table.list_indices()
            )

            def fetch(fetch_limit: int, bypass_vector_index: bool = False):
                search_query = table.search(query_vector)
                if bypass_vector_index:
                    search_query = search_query.bypass_vector_index()
                if filters:
                    search_query = search_query.where(
                        " AND ".join(filters),
                        prefilter=True,
                    )
                return search_query.limit(fetch_limit).to_list()

            def merge_results(by_key, candidates):
                for candidate in candidates:
                    key = _search_section_key(candidate)
                    distance = float(candidate.get("_distance", 0))
                    current = by_key.get(key)
                    if current is None or distance < float(current.get("_distance", 0)):
                        by_key[key] = candidate

            fetch_limit = limit
            distinct_results = {}
            while True:
                candidates = fetch(fetch_limit)
                merge_results(distinct_results, candidates)
                if len(distinct_results) >= limit:
                    break
                if len(candidates) < fetch_limit:
                    if not has_vector_index:
                        break
                    # ANN は limit 未満で返っても候補を取りこぼすことがある。
                    # 不足時だけ index を迂回し、全行を対象に追加取得する。
                    distinct_results = {}
                    fetch_limit = max(fetch_limit, limit)
                    while True:
                        candidates = fetch(fetch_limit, bypass_vector_index=True)
                        merge_results(distinct_results, candidates)
                        if len(distinct_results) >= limit or len(candidates) < fetch_limit:
                            break
                        fetch_limit *= 2
                    break
                fetch_limit *= 2

            return sorted(
                distinct_results.values(),
                key=lambda result: float(result.get("_distance", 0)),
            )[:limit]

        results = self._read_table(SECTIONS_TABLE, execute_search)

        # 結果を整形（snake_case形式で返す - TypeScript側で変換される）
        formatted_results = []
        for result in results:
            formatted_results.append({
                "id": result["id"],
                "document_path": result["document_path"],
                "document_hash": result["document_hash"],
                "heading": result["heading"],
                "depth": result["depth"],
                "content": result["content"],
                "score": float(result.get("_distance", 0)),
                "is_dirty": result["is_dirty"],
                "token_count": result["token_count"],
                # Task 14 Phase 2: 新しいフィールドを追加
                "start_line": result.get("start_line"),
                "end_line": result.get("end_line"),
                "section_number": result.get("section_number"),
            })

        return {
            "results": formatted_results,
            "total": len(formatted_results)
        }

    def get_sections_by_path(self, params: Dict[str, Any]) -> Dict[str, List]:
        """指定パスのセクションを取得"""
        document_path = params.get("documentPath")
        if not document_path:
            raise ValueError("documentPath parameter is required")

        results = self._read_table(
            SECTIONS_TABLE,
            lambda table: table.search()
            .where(f"document_path = '{_escape_sql(document_path)}'")
            .to_list(),
        )

        # 結果をフォーマット
        formatted_sections = [self.format_section(section) for section in results]

        return {"sections": formatted_sections}

    def get_section_by_id(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """IDでセクションを取得"""
        section_id = params.get("sectionId")
        if not section_id:
            raise ValueError("sectionId parameter is required")

        results = self._read_table(
            SECTIONS_TABLE,
            lambda table: table.search().where(f"id = '{_escape_sql(section_id)}'").to_list(),
        )

        if not results:
            raise ValueError(f"Section not found: {section_id}")

        return {"section": self.format_section(results[0])}

    def delete_sections_by_path(self, params: Dict[str, Any]) -> Dict[str, int]:
        """指定パスのセクションを削除"""
        document_path = params.get("documentPath")
        if not document_path:
            raise ValueError("documentPath parameter is required")

        table = self._get_sections_table()
        table.delete(f"document_path = '{_escape_sql(document_path)}'")
        self._maybe_optimize(table,"sections")

        return {"deleted": True}

    def find_sections_by_path_and_hash(self, params: Dict[str, Any]) -> Dict[str, List]:
        """特定のdocument_pathとdocument_hashのセクションを取得"""
        document_path = params.get("documentPath")
        document_hash = params.get("documentHash")

        if not document_path:
            raise ValueError("documentPath parameter is required")
        if not document_hash:
            raise ValueError("documentHash parameter is required")

        # 存在確認用途では1件だけ取得すれば十分（IndexWorkerでの使用を想定）
        # limit指定がない場合は1件のみ取得（デフォルト）
        limit = params.get("limit", 1)

        results = self._read_table(
            SECTIONS_TABLE,
            lambda table: table.search()
            .where(f"document_path = '{_escape_sql(document_path)}' AND document_hash = '{_escape_sql(document_hash)}'")
            .limit(limit)
            .to_list(),
        )

        # 結果をフォーマット
        formatted_sections = [self.format_section(section) for section in results]

        return {"sections": formatted_sections}

    def delete_sections_by_path_except_hash(self, params: Dict[str, Any]) -> Dict[str, int]:
        """指定パスのセクションのうち、指定したhash以外を削除"""
        document_path = params.get("documentPath")
        document_hash = params.get("documentHash")

        if not document_path:
            raise ValueError("documentPath parameter is required")
        if not document_hash:
            raise ValueError("documentHash parameter is required")

        table = self._get_sections_table()

        # 指定したhash以外を削除
        table.delete(f"document_path = '{_escape_sql(document_path)}' AND document_hash != '{_escape_sql(document_hash)}'")
        self._maybe_optimize(table,"sections")

        return {"deleted": True}

    def mark_dirty(self, params: Dict[str, Any]) -> Dict[str, int]:
        """指定パスのセクションをDirtyにマーク"""
        document_path = params.get("documentPath")
        if not document_path:
            raise ValueError("documentPath parameter is required")

        table = self._get_sections_table()
        # LanceDBの更新操作
        table.update(
            where=f"document_path = '{_escape_sql(document_path)}'",
            values={"is_dirty": True}
        )
        self._maybe_optimize(table,"sections")

        return {"marked": True}

    def get_dirty_sections(self, params: Dict[str, Any]) -> Dict[str, List]:
        """Dirtyなセクションを取得"""
        limit = params.get("limit", 100)

        results = self._read_table(
            SECTIONS_TABLE,
            lambda table: table.search()
            .where("is_dirty = true")
            .limit(limit)
            .to_list(),
        )

        # 結果をフォーマット
        formatted_sections = [self.format_section(section) for section in results]

        return {"sections": formatted_sections}

    def get_stats(self) -> Dict[str, Any]:
        """統計情報を取得"""
        total, dirty_count = self._read_table(
            SECTIONS_TABLE,
            lambda table: (
                table.count_rows(),
                table.count_rows(filter="is_dirty = true"),
            ),
        )

        # ユニークな文書数は補助値のため、従来どおり一般エラー時は0にする。
        try:
            total_documents = self._read_table(
                SECTIONS_TABLE,
                lambda table: len(
                    table.to_lance()
                    .scanner(columns=["document_path"])
                    .to_table()
                    .column("document_path")
                    .unique()
                ),
            )
        except Exception as error:
            if is_lance_not_found(error):
                raise
            sys.stderr.write(f"Warning: Could not get unique document count: {error}\n")
            sys.stderr.flush()
            total_documents = 0

        return {
            "totalSections": total,
            "dirtyCount": dirty_count,
            "totalDocuments": total_documents
        }

    # ========================================
    # IndexRequest操作
    # ========================================

    def create_index_request(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """IndexRequestを作成"""
        # バリデーション（作成時用）
        validate_index_request(params, for_creation=True)

        table = self._get_index_requests_table()

        # IDを生成
        request_id = str(uuid.uuid4())

        # タイムスタンプをPyArrow形式に変換（ミリ秒精度）
        now = pd.Timestamp.now(tz='UTC').floor('ms')
        request_data = {
            "id": request_id,
            "document_path": params["document_path"],
            "document_hash": params["document_hash"],
            "status": "pending",  # 作成時は常にpending
            "created_at": now,
            "started_at": None,
            "completed_at": None,
            "error": None,
        }

        # データを追加
        table.add([request_data])
        self._maybe_optimize(table,"index_requests")

        # 完全なリクエストオブジェクトを返す（camelCaseに変換）
        return {
            "id": request_data["id"],
            "documentPath": request_data["document_path"],
            "documentHash": request_data["document_hash"],
            "status": request_data["status"],
            "createdAt": request_data["created_at"].isoformat(),
            "startedAt": None,
            "completedAt": None,
            "error": None,
        }

    def find_index_requests(self, params: Dict[str, Any]) -> Dict[str, List]:
        """IndexRequestを検索"""
        # limit指定（デフォルト1000、大規模プロジェクトでのメモリ保護）
        limit = params.get("limit", 1000)

        # フィルタ条件の構築
        where_clauses = []

        if "document_path" in params:
            where_clauses.append(f"document_path = '{_escape_sql(params['document_path'])}'")

        if "document_hash" in params:
            where_clauses.append(f"document_hash = '{_escape_sql(params['document_hash'])}'")

        if "status" in params:
            status = params["status"]
            if isinstance(status, list):
                # 複数のstatusをORで結合
                status_clauses = [f"status = '{_escape_sql(s)}'" for s in status]
                where_clauses.append(f"({' OR '.join(status_clauses)})")
            else:
                where_clauses.append(f"status = '{_escape_sql(status)}'")

        # order指定
        order = params.get("order", "created_at ASC")
        def execute_query(table):
            query = table.search()
            if where_clauses:
                query = query.where(" AND ".join(where_clauses))
            return query.limit(limit).to_list()

        results = self._read_table(INDEX_REQUESTS_TABLE, execute_query)

        # ソート
        if "DESC" in order:
            results = sorted(results, key=lambda x: x.get("created_at", pd.Timestamp.min), reverse=True)
        else:
            results = sorted(results, key=lambda x: x.get("created_at", pd.Timestamp.min))

        # 結果をフォーマット
        formatted_requests = []
        for req in results:
            formatted_req = {
                "id": req["id"],
                "documentPath": req["document_path"],
                "documentHash": req["document_hash"],
                "status": req["status"],
                "createdAt": _safe_timestamp(req.get("created_at")),
                "startedAt": _safe_timestamp(req.get("started_at")),
                "completedAt": _safe_timestamp(req.get("completed_at")),
                "error": _safe_value(req.get("error")),
            }
            formatted_requests.append(formatted_req)

        return {"requests": formatted_requests}

    def count_index_requests(self, params: Dict[str, Any]) -> Dict[str, int]:
        """IndexRequestの件数をカウント（高速）"""
        # フィルタ条件の構築（find_index_requestsと同じロジック）
        where_clauses = []

        if "document_path" in params:
            where_clauses.append(f"document_path = '{_escape_sql(params['document_path'])}'")

        if "document_hash" in params:
            where_clauses.append(f"document_hash = '{_escape_sql(params['document_hash'])}'")

        if "status" in params:
            status = params["status"]
            if isinstance(status, list):
                # 複数のstatusをORで結合
                status_clauses = [f"status = '{_escape_sql(s)}'" for s in status]
                where_clauses.append(f"({' OR '.join(status_clauses)})")
            else:
                where_clauses.append(f"status = '{_escape_sql(status)}'")

        # count_rows()を使用（インデックスが利用される）
        where_str = " AND ".join(where_clauses) if where_clauses else None
        count = self._read_table(
            INDEX_REQUESTS_TABLE,
            lambda table: table.count_rows(filter=where_str)
            if where_str
            else table.count_rows(),
        )

        return {"count": count}

    def update_index_request(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """IndexRequestを更新"""
        request_id = params.get("id")
        if not request_id:
            raise ValueError("Missing required field: id")

        updates = params.get("updates", {})
        if not updates:
            raise ValueError("Missing required field: updates")

        table = self._get_index_requests_table()

        # タイムスタンプの変換（ミリ秒精度）
        if "started_at" in updates and updates["started_at"]:
            updates["started_at"] = pd.Timestamp(updates["started_at"], tz='UTC').floor('ms')
        if "completed_at" in updates and updates["completed_at"]:
            updates["completed_at"] = pd.Timestamp(updates["completed_at"], tz='UTC').floor('ms')

        # 更新実行
        table.update(
            where=f"id = '{_escape_sql(request_id)}'",
            values=updates
        )
        self._maybe_optimize(table,"index_requests")

        # 更新後のオブジェクトを取得して返す
        df = self._read_table(
            INDEX_REQUESTS_TABLE,
            lambda table: table.search()
            .where(f"id = '{_escape_sql(request_id)}'")
            .limit(1)
            .to_pandas(),
        )
        if len(df) == 0:
            raise ValueError(f"Request not found after update: {request_id}")

        req = df.iloc[0].to_dict()
        return {
            "id": req["id"],
            "documentPath": req["document_path"],
            "documentHash": req["document_hash"],
            "status": req["status"],
            "createdAt": _safe_timestamp(req.get("created_at")),
            "startedAt": _safe_timestamp(req.get("started_at")),
            "completedAt": _safe_timestamp(req.get("completed_at")),
            "error": _safe_value(req.get("error")),
        }

    def update_many_index_requests(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """複数のIndexRequestを更新"""
        filter_params = params.get("filter", {})
        updates = params.get("updates", {})

        if not updates:
            raise ValueError("Missing required field: updates")

        # フィルタ条件の構築
        where_clauses = []

        if "document_path" in filter_params:
            where_clauses.append(f"document_path = '{_escape_sql(filter_params['document_path'])}'")

        if "status" in filter_params:
            where_clauses.append(f"status = '{_escape_sql(filter_params['status'])}'")

        if "created_at" in filter_params:
            created_at = filter_params["created_at"]
            if "$lt" in created_at:
                timestamp = pd.Timestamp(created_at["$lt"])
                where_clauses.append(f"created_at < timestamp '{timestamp.isoformat()}'")
            if "$gt" in created_at:
                timestamp = pd.Timestamp(created_at["$gt"])
                where_clauses.append(f"created_at > timestamp '{timestamp.isoformat()}'")

        if not where_clauses:
            raise ValueError("Filter conditions are required for bulk update")

        # タイムスタンプの変換（ミリ秒精度）
        if "completed_at" in updates and updates["completed_at"]:
            updates["completed_at"] = pd.Timestamp(updates["completed_at"], tz='UTC').floor('ms')

        where_str = " AND ".join(where_clauses)
        if params.get("refresh_connection", False):
            # takeover 前の別プロセスによる更新を含む最新 snapshot で復旧し、
            # 後続の照合・処理も同じ接続から読む。
            refreshed_db = connect_lancedb(self.db_path)
            refreshed_table = refreshed_db.open_table(INDEX_REQUESTS_TABLE)
            self.db = refreshed_db
            self._index_requests_table = refreshed_table
        table = self._get_index_requests_table()
        count = table.count_rows(filter=where_str)
        table.update(
            where=where_str,
            values=updates
        )
        self._maybe_optimize(table, "index_requests")

        return {"updated": True, "count": count}

    def skip_captured_index_requests(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Skip only captured pending requests for the specified path."""
        ids = params.get("ids", [])
        path = params.get("documentPath")
        if not ids:
            return {"updated": True}
        if not path or len(ids) > 1000 or not all(isinstance(i, str) for i in ids):
            raise ValueError("Invalid duplicate request filter")
        quoted = ", ".join(f"'{_escape_sql(i)}'" for i in ids)
        where = f"id IN ({quoted}) AND status = 'pending' AND document_path = '{_escape_sql(path)}'"
        self._get_index_requests_table().update(
            where=where, values={"status": "skipped", "completed_at": pd.Timestamp.now(tz='UTC').floor('ms')}
        )
        return {"updated": True}

    def get_indexed_paths(self) -> Dict[str, List]:
        """Return every distinct section path, including documents without requests."""
        df = self._read_table(
            SECTIONS_TABLE,
            lambda table: table.search()
            .select(["document_path"])
            .limit(None)
            .to_pandas(),
        )
        return {"paths": df["document_path"].unique().tolist()}

    def get_paths_with_status(self, params: Dict[str, Any]) -> Dict[str, List]:
        """特定のstatusを持つdocument_pathを取得"""
        statuses = params.get("statuses", [])
        if not statuses:
            raise ValueError("Missing required field: statuses")

        # statusフィルタの構築
        status_clauses = [f"status = '{_escape_sql(s)}'" for s in statuses]
        where_str = " OR ".join(status_clauses)

        # クエリ実行（document_pathカラムのみ取得でメモリ効率化）
        df = self._read_table(
            INDEX_REQUESTS_TABLE,
            lambda table: table.search()
            .where(where_str)
            .select(["document_path"])
            .limit(None)
            .to_pandas(),
        )

        # ユニークなdocument_pathを抽出
        paths = df["document_path"].unique().tolist()

        return {"paths": paths}

    def claim_writer(self, params: Dict[str, Any]) -> Dict[str, Any]:
        writer_id = params["writer_id"]
        host = params["host"]
        pid = params["pid"]
        table = self.db.open_table(WRITER_HEARTBEAT_TABLE)
        now = pd.Timestamp.now(tz='UTC').floor('ms')
        self._add_heartbeat_with_retry(table, {
            "writer_id": writer_id,
            "host": host,
            "pid": np.int32(pid),
            "state": "claiming",
            "updated_at": now,
        })
        self._maybe_optimize(table, WRITER_HEARTBEAT_TABLE)
        return {"success": True, "writer_id": writer_id, "state": "claiming"}

    def update_heartbeat(self, params: Dict[str, Any]) -> Dict[str, Any]:
        writer_id = params["writer_id"]
        host = params["host"]
        pid = params["pid"]
        state = params.get("state", "watching")
        if params.get("warnings") is not None:
            state = json.dumps({"state": state, "warnings": params["warnings"]}, ensure_ascii=False)
        table = self.db.open_table(WRITER_HEARTBEAT_TABLE)
        now = pd.Timestamp.now(tz='UTC').floor('ms')
        self._add_heartbeat_with_retry(table, {
            "writer_id": writer_id,
            "host": host,
            "pid": np.int32(pid),
            "state": state,
            "updated_at": now,
        })
        self._maybe_optimize(table, WRITER_HEARTBEAT_TABLE)
        return {"success": True, "updated_at": now.isoformat()}

    def get_writer_heartbeat(self) -> Dict[str, Any]:
        # 他プロセスの書き込みを確実に反映するため、新しいDB接続で読み取る
        fresh_db = connect_lancedb(self.db_path)
        results = read_table_with_retry(
            fresh_db,
            WRITER_HEARTBEAT_TABLE,
            lambda table: table.search().limit(1).to_list(),
        )
        if len(results) == 0:
            return {"exists": False}
        row = results[0]
        state = row["state"]
        warnings = None
        try:
            decoded = json.loads(state)
            if (isinstance(decoded, dict) and isinstance(decoded.get("state"), str)
                    and isinstance(decoded.get("warnings"), list)
                    and all(isinstance(item, str) for item in decoded["warnings"])):
                state = decoded["state"]
                warnings = decoded["warnings"]
        except (ValueError, TypeError):
            pass
        updated_at = row["updated_at"]
        # タイムゾーンなしの既存データも UTC で保存されている。
        if updated_at.tzinfo is None:
            updated_at = updated_at.replace(tzinfo=timezone.utc)
        age_seconds = (datetime.now(timezone.utc) - updated_at).total_seconds()
        return {
            "exists": True,
            "heartbeat": {
                "writer_id": row["writer_id"],
                "host": row["host"],
                "pid": int(row["pid"]),
                "state": state,
                "warnings": warnings,
                "updated_at": updated_at.isoformat(),
                "age_seconds": age_seconds,
            }
        }

    def release_writer(self, params: Dict[str, Any]) -> Dict[str, Any]:
        writer_id = params["writer_id"]

        def remember_table(current):
            nonlocal table
            table = current

        table = None

        results = read_table_with_retry(
            self.db,
            WRITER_HEARTBEAT_TABLE,
            lambda current: current.search().limit(1).to_list(),
            table=table,
            on_table_change=remember_table,
        )
        if len(results) > 0 and results[0]["writer_id"] != writer_id:
            return {"success": False, "reason": "not_current_master"}
        table.delete("writer_id IS NOT NULL")
        self._maybe_optimize(table, WRITER_HEARTBEAT_TABLE)
        return {"success": True}


    def probe_repair_table(self, params: Dict[str, Any]) -> Dict[str, Any]:
        name = params.get("table")
        if name not in ALL_TABLES:
            raise ValueError("Unknown repair table")
        if name not in self.db.table_names():
            raise ValueError(f"Table does not exist: {name}")
        try:
            read_table_with_retry(
                self.db, name, lambda table: table.count_rows()
            )
            return {"readable": True}
        except Exception as e:
            return {"readable": False, "error": str(e)}

    def check_repair_dimension(self, params: Dict[str, Any]) -> Dict[str, Any]:
        dimension = params.get("dimension")
        if not isinstance(dimension, int) or isinstance(dimension, bool) or dimension <= 0:
            raise ValueError("Invalid vector dimension")
        identity = self._read_table(
            "embedding_identity", lambda table: table.to_arrow().to_pylist()
        )
        if len(identity) != 1 or identity[0].get("dimension") != dimension:
            raise ValueError("Cannot confirm embedding dimension")
        return {"confirmed": True}

    def recreate_repair_table(self, params: Dict[str, Any]) -> Dict[str, Any]:
        if self.read_only:
            raise ValueError("Cannot recreate a table in read-only mode")
        name = params.get("table")
        if name not in ALL_TABLES:
            raise ValueError("Unknown repair table")
        if self.probe_repair_table(params)["readable"]:
            raise ValueError("Selected table is readable")
        if name == SECTIONS_TABLE:
            dimension = params.get("dimension")
            self.check_repair_dimension(params)
            schema = get_sections_schema(dimension)
        elif name == INDEX_REQUESTS_TABLE:
            schema = get_index_requests_schema()
        else:
            schema = get_writer_heartbeat_schema()
        self.db.drop_table(name)
        self.db.create_table(name, schema=schema)
        return {"recreated": name}

    def repair_tables(self) -> Dict[str, Any]:
        """通常の保守では不明な読み取りエラーを理由にテーブルを削除しない。"""
        results = {}

        try:
            existing_tables = self.db.table_names()
        except Exception as e:
            sys.stderr.write(f"[Repair] Failed to read table list: {e}\n")
            sys.stderr.flush()
            return {"tables": {}, "repairedCount": 0, "initTablesError": f"Failed to read table list: {str(e)}"}

        for table_name in ALL_TABLES:
            try:
                if table_name not in existing_tables:
                    results[table_name] = {"status": "missing", "error": "Table is missing"}
                    continue

                self._read_table(table_name, lambda table: table.count_rows())
                results[table_name] = {"status": "ok"}
            except Exception as e:
                error_msg = str(e)
                sys.stderr.write(f"[Repair] Table {table_name} is unreadable: {error_msg}\n")
                sys.stderr.flush()
                results[table_name] = {"status": "unreadable", "error": error_msg}

        return {"tables": results, "repairedCount": 0, "createdCount": 0}


def main():
    """メインループ"""
    # 標準入出力をUTF-8で明示的にラップ
    sys.stdin = io.TextIOWrapper(sys.stdin.buffer, encoding='utf-8')
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', line_buffering=True)

    if '--prepare-only' in sys.argv[1:]:
        # Provider preparation must not construct a DB worker or open the index.
        provider = os.environ.get('SEARCH_DOCS_EMBEDDING_PROVIDER', '')
        if provider not in EMBEDDING_PROVIDERS:
            raise RuntimeError(f'Unknown embedding provider: {provider}')
        preparation = SearchDocsWorker.__new__(SearchDocsWorker)
        preparation.embedding_url = preparation._get_embedding_url()
        EMBEDDING_PROVIDERS[provider](preparation, prepare_only=True)
        print(json.dumps(preparation._prepared_identity), flush=True)
        return

    db_path = SearchDocsWorker._get_db_path()
    read_only = SearchDocsWorker._is_read_only()
    worker = SearchDocsWorker(db_path=db_path, read_only=read_only)

    # 標準入力からJSON-RPCリクエストを読み取る
    for line in sys.stdin:
        try:
            request = json.loads(line)
            response = worker.handle_request(request)
            response = _sanitize_for_json(response)
            print(json.dumps(response, ensure_ascii=False, default=_json_default), flush=True)
        except json.JSONDecodeError as e:
            sys.stderr.write(f"Invalid JSON: {e}\n")
            sys.stderr.flush()
        except Exception as e:
            sys.stderr.write(f"Error: {e}\n")
            sys.stderr.write(f"Traceback: {traceback.format_exc()}\n")
            sys.stderr.flush()


if __name__ == "__main__":
    main()
