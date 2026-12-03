# Docker構成

search-docsは、Docker化されたMCPサーバとして配布・利用できます。Docker化により、ランタイム依存（Node.js, Python, uv）を排除し、セキュアな境界で実行できます。

## コンセプト: 1イメージ・2モード

**1つのDockerイメージ**で、起動モードにより役割を切り替えます：

```
otolab/search-docs-mcp:<version>

  A) MCPサーバモード（デフォルト / CMD）
     └─ WatcherProcess内蔵（heartbeat調停で自動協調）
     └─ EmbeddingServerProcessが自動検出・起動（TypeScript管理）
        → 外部検出 → Docker service → host.docker.internal → ローカルspawn

  B) Embeddingサーバモード（--mode=embedding-server）
     └─ HTTP で待ち受け、複数MCPサーバから共有利用
```

Embeddingサーバは自動検出できます。特定のサーバだけを使いたい場合は `EMBEDDING_URL` で明示してください。ファイル監視（WatcherProcess）は各サーバに内蔵されており、Heartbeat調停で1つだけがmasterとして動作します。

## 利用形態

### 単体利用（大多数のユーザー）

```bash
docker run --name search-docs-mcp -i \
  --log-driver=json-file \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -v .:/workspace:ro \
  -v ./.search-docs:/workspace/.search-docs \
  otolab/search-docs-mcp:latest
```

→ Embeddingサーバなし → ローカルモデルロード → 全部入りで動作

### Git linked worktree からの利用

自動判定できる場合、検索・監視するのは main worktree の checkout 内容です。起動元の linked worktree の編集は反映されず、文書パスは main のプロジェクトルートからの相対パスになります。

上記の標準マウントを linked 側から実行すると、通常 `.git` に書かれたホストの gitdir がコンテナから見えません。その場合は stderr に警告し、従来どおり linked 側を起点にするため、独立した index が作られることがあります。

標準的な `.git` 配置で main と共有するには、main・linked と Git 管理領域が `.git` と逆参照に記録されたパスでコンテナから見える必要があります。main の `.search-docs` は読み書き可能にします。例えば `MAIN` と `LINKED` にシンボリックリンク解決済みのホスト絶対パスを設定したうえで:

```bash
mkdir -p "$MAIN/.search-docs"
docker run --rm -i \
  -v "$MAIN:$MAIN:ro" \
  -v "$MAIN/.search-docs:$MAIN/.search-docs" \
  -v "$LINKED:$LINKED:ro" \
  otolab/search-docs-mcp:latest --project-dir "$LINKED"
```

既存の保存先共有登録は、同じ index だけでなく、正規化された root・保存先パスとファイル設定も照合します。ホストとコンテナで異なるパスにマウントした場合は、同じ実体でも共有登録が拒否されることがあります。main の設定に別の保存先が指定されている場合は、その実際のパスと権限も揃えてください。Docker Desktop ではホストの実パスがコンテナからマウント可能であることも必要です。

一時 fixture で、標準マウント時の警告・fallback と、同じ絶対パスでマウントした場合のホスト／コンテナ間の共有登録を確認しています。ホストと Docker MCP の同時検索・Watcher の failover はこの検証には含まれていません。

独立して使いたい場合は、`SEARCH_DOCS_CONFIG` に linked 側の設定パスを指定してください。MCP のコンテナ内で読めるパスを指定する必要があります。

### ログ

MCP のアプリログはコンテナの stderr に出力され、Docker logging driver が収集します。上記の `.search-docs` volume は索引などのプロジェクトデータ用で、ログ保存には使いません。起動メタデータ（role・PID・起動時刻・バージョン・projectRoot）も `docker logs` で確認できます。

この例は Docker Engine の `json-file` driver に、1ファイル 10 MiB・最大3ファイルのローテーションを指定しています。標準の `json-file` driver は、Docker daemon 側で別途設定されていない限りサイズ上限がありません。`--log-opt` を省くと有限保持は保証されません。

コンテナが動作中なら別のターミナルからログを追えます。停止後も確認する場合はコンテナを削除せず、取得後に明示的に削除してください:

```bash
docker logs -f search-docs-mcp
docker logs search-docs-mcp
docker rm search-docs-mcp
```

`docker run --rm` は終了時にコンテナとローカルの `json-file` ログを削除するため、終了後の `docker logs` は使えません。この挙動はDocker Desktop上で、`json-file` driverを指定した短命コンテナを起動・終了して確認しました。実行中に取得するか、終了後も調べる必要がある場合は `--rm` を外し、名前付きコンテナをログ取得後に削除してください。

`SEARCH_DOCS_LOG_PATH` はホスト上で動くMCP・serverのファイルログ先として引き続き使われます。Docker MCPではファイル出力に使わず、環境変数が渡された場合は無視したことをstderrに警告してDocker logging driverへ出力します。

Docker MCP Toolkitのgateway経由は、ここで実測した直接 `docker run` とは別の起動経路です。手元で確認したDocker MCP Toolkit v0.40.3には `docker mcp run` コマンドはなく、gatewayの起動ヘルプにも個別コンテナのlogging driver / 保持量を指定するオプションはありませんでした。その経路のdriver設定、有限保持、終了後のログ取得は未検証です。有限保持を確認した起動例としては、上記の明示的な `docker run` を使ってください。

### 共有利用（ヘビーユーザー / 複数プロジェクト）

#### オプション1: Docker Embeddingサーバ

```bash
# 1回だけ: Embeddingサーバを起動
docker run -d \
  --name search-docs-embedding \
  --network search-docs-net \
  --restart=unless-stopped \
  -p 127.0.0.1:24281:24281 \
  otolab/search-docs-mcp:latest
  --mode=embedding-server

# 各プロジェクト: MCPサーバ（WatcherProcess内蔵、heartbeat調停で自動協調）
docker run --rm -i \
  --log-driver=json-file \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -v .:/workspace:ro \
  -v ./.search-docs:/workspace/.search-docs \
  otolab/search-docs-mcp:latest
```

→ Embeddingサーバ自動検出 → 軽量動作（メモリ節約）

メモリ: 120MB x N → 120MB x 1（共有サーバ）+ 軽量MCP x N

標準イメージには ONNX ランタイムが含まれます。Docker 内で torch ランタイムを使う場合は、リポジトリから追加依存とモデルを含むイメージをビルドしてください。モデルの取得にはビルド時にネットワーク接続が必要です。

```bash
docker build --build-arg INCLUDE_TORCH=true -t search-docs-mcp:torch .
docker run --rm -p 127.0.0.1:24281:24281 \
  -e EMBEDDING_RUNTIME=torch \
  search-docs-mcp:torch --mode=embedding-server
```

MCP サーバモードで builtin embedding の `runtime` を `torch` に設定してローカル起動する場合も、このイメージを使用します。既存の共有 Embedding サーバが検出された場合は、そのサーバが優先されます。torch とその依存によりイメージサイズは増加します。

#### オプション2: ホスト側Embeddingサーバ（GPU/CoreML対応）

ホスト側でEmbeddingサーバを直接起動すると、GPU/CoreMLアクセラレーションを利用できます。Docker MCPサーバは `host.docker.internal:24281` 経由で自動検出します。

```bash
# ホスト側でEmbeddingサーバを起動（CLIツールが必要）
search-docs embedding start

# 各プロジェクト: Docker MCPサーバ（自動的にホスト側のEmbeddingサーバを検出）
docker run --rm -i \
  --log-driver=json-file \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -v .:/workspace:ro \
  -v ./.search-docs:/workspace/.search-docs \
  otolab/search-docs-mcp:latest
```

**メリット**:
- **GPU/CoreMLアクセラレーション**: Apple Silicon（CoreML）やNVIDIA GPU（CUDA）を活用
- **高速な推論**: CPU-onlyのDockerコンテナより高速
- **複数プロジェクト共有**: 1つのサーバで複数のMCPサーバから利用可能

**前提条件**:
- `@search-docs/cli` パッケージがインストールされていること（`npm install -g @search-docs/cli`）
- ホスト側に `uv` と Python 3.12+ がインストールされていること

**詳細**: [CLI コマンドリファレンス - embedding コマンド](./cli-reference.md#embedding-コマンド)

### Watcher調停（複数インスタンス）

同じプロジェクトディレクトリで複数のMCPサーバが起動すると、Heartbeat調停により1つだけがmaster（watching状態）になります。他のインスタンスはsleeping状態で待機し、masterが停止すると自動的にfailoverします。

## 環境変数

| 変数 | 説明 | デフォルト |
|------|------|-----------|
| `EMBEDDING_URL` | builtin の `indexing.embedding.url` がなければ使用するURL。設定時は選ばれたURLへの接続が必須 | - |
| `SEARCH_DOCS_LOG_PATH` | 非DockerのMCP / サーバプロセスログのベースパス。Docker MCPでは無視され、stderrに警告を出してlogging driverへ記録 | 非Dockerでは `.search-docs/server.log` |
| `EMBEDDING_MODEL` | Ollamaで使用するモデル名。Ollama利用時は必須 | - |
| `EMBEDDING_SERVER_PORT` | Embeddingサーバポート | `24281` |
| `EMBEDDING_RUNTIME` | standalone Embedding サーバのランタイム（`onnx` または `torch`） | `onnx` |

**注**: 以前の `SEARCH_DOCS_DOCKER_EMBEDDING_URL` 環境変数は廃止されました。`EmbeddingServerProcess`が自動検出するため不要です。

非DockerのMCP・server・CLIは、プロセス別ファイルで現行1 MiB + 3世代を保持します。macOS/Linuxの通常環境では、次回起動時にOSのプロセス開始時刻を照合し、終了済みセットを新しい順に10セット残して整理します。このときの保持総数は「終了済み10セット＋現在稼働中のプロセス数」です。PIDが稼働中の場合はOSのプロセス開始時刻とログの起動時刻を照合し、PID再利用後に残ったログを区別します。OSから開始時刻を取得できない場合や時刻の精度上区別できない場合は誤削除を避けて保持するため、その条件では10セット上限を保証できません。Docker MCPの保持はlogging driverが担います。`json-file` を使う場合は各コンテナに `max-size` と `max-file` を指定してください。Docker daemonの標準設定や別driverの保持期間はこのアプリでは制御しません。

## Embeddingサーバ自動検出

builtin provider では、MCPサーバ起動時に `EmbeddingServerProcess`（TypeScript管理）が次の順序で接続先を選びます。

1. 指定URLは `indexing.embedding.url`、`EMBEDDING_URL`、`indexing.embeddingUrl` の順で最初のものを使う。`EMBEDDING_URL` が設定されていれば、選ばれたURLに接続できない場合は停止する。設定されていなければ、指定URLの失敗時は手順3へ進む
2. URLが指定されていない場合、`http://127.0.0.1:24281` を試す
3. `http://search-docs-embedding:24281`、次に `http://host.docker.internal:24281` を試す
4. 見つからなければローカルの子を起動する

つまり `indexing.embedding.url` と `EMBEDDING_URL` の両方がある場合、前者を必須の接続先として扱います。外部providerを明示した場合は別の接続検証を行い、ローカル起動にはフォールバックしません。

`indexing.embedding.runtime` は手順 4 でローカル起動する場合に使われます。検出済みの共有サーバを選ぶ際に runtime の一致は確認しません。別ポートで起動した torch サーバを指定する例は [ユーザーガイド](user-guide.md#外部-embedding-provider) を参照してください。

**注意**: Docker内から `localhost` はコンテナ自身を指します。ホスト側のサービスには `host.docker.internal`（macOS/Windows）を使います。Linux では `--add-host=host.docker.internal:host-gateway` が必要です。

**検出エンドポイント**: 内蔵サーバは `/health` と `/ready`、Ollama は `/api/tags` を確認します。Ollama ではさらに指定モデルで試験的にベクトルを生成し、次元を確認します。

**管理**: `packages/server/src/embedding/embedding-server-process.ts`

## Dockerイメージ構成

### マルチステージビルド

```
Stage 1: python-deps    ─ Python依存（uv sync）+ モデルダウンロード
Stage 2: node-build     ─ pnpm install + TypeScript build
Stage 3: runtime        ─ 実行環境（Node + Python + 成果物 + モデル）
```

**ベースイメージ**: `node:22-slim` + Python/uvインストール

**イメージ内容**:
- Node.js + TypeScriptビルド成果物
- Python + uv + .venv（LanceDB, sentence-transformers等）
- ruri-v3-30m モデル（約60MB、焼き込み済み）
- エントリポイントスクリプト（モード分岐、簡素化済み28行）

### 設定の固定ルール（Docker実行時）

内蔵モデルの次元は `/health` から取得します。Ollama の場合は設定ファイルの `indexing.vectorDimension` を使います。`indexing.embeddingModel` は Ollama のモデル選択には使いません。

| 設定項目 | Docker実行時 | 理由 |
|---------|:-----------:|------|
| `indexing.embeddingModel` | 情報表示用 | モデルはサーバ側で選択 |
| `indexing.vectorDimension` | Ollamaへの出力次元指定 | 指定可能な次元はモデルに依存 |
| `indexing.embeddingUrl` | 環境変数の次に試す | 失敗時は自動検出に進む |
| `indexing.maxTokensPerSection` | ユーザー設定を尊重 | 分割粒度、互換性に影響しない |
| `indexing.maxDepth` | ユーザー設定を尊重 | 同上 |
| `files.*` | ユーザー設定を尊重 | プロジェクト固有 |
| `search.*` | ユーザー設定を尊重 | プロジェクト固有 |
| `worker.*` | ユーザー設定を尊重 | チューニング項目 |

### OllamaをDocker MCPから使う

ホストでOllamaを起動し、対応するEmbeddingモデルを用意します。例の `qwen3-embedding:0.6b` は多言語モデルの候補です。macOSのDocker DesktopとOllama 0.40.16では、256次元での索引・検索・再起動を確認しています。日本語検索の品質は未検証です。モデルが指定された次元を返せない場合、データベースの初期化が失敗します。

```bash
ollama pull qwen3-embedding:0.6b
docker run --rm -i \
  --log-driver=json-file \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -v "${PWD}:/workspace:ro" \
  -v "${PWD}/.search-docs:/workspace/.search-docs" \
  -e EMBEDDING_URL=http://host.docker.internal:11434 \
  -e EMBEDDING_MODEL=qwen3-embedding:0.6b \
  otolab/search-docs-mcp:latest
```

ホスト側のOllamaがコンテナから到達可能なアドレスで待ち受ける必要があります。Linuxでは上記コマンドに `--add-host=host.docker.internal:host-gateway` を追加します。`EMBEDDING_MODEL` には `/api/tags` に存在するモデルを指定してください。Ollama v0.21.0ではruri-v3のModernBERTに対応していないため、従来のruri-v3は当面内蔵ONNXサーバで利用してください。

既存の `indexing.embeddingUrl` を厳格な接続に移行するには、同じURLを `EMBEDDING_URL` に設定します。`indexing.embedding.url` の設定がなければ環境変数のURLが使われ、接続できない場合に他のサーバへ切り替わりません。設定ファイルだけを残した場合は従来どおり fallback します。

### モデル変更とインデックスの再作成

インデックスはモデル、Ollamaのモデルdigest、次元を記録します。異なるモデルや次元で開こうとすると、データベースの初期化が失敗し、検索と索引更新を利用できません。識別情報のない既存インデックスは、従来の内蔵ONNXモデルでは利用を継続できますが、Ollamaへの切替時は再作成が必要です。既存データを自動削除することはありません。

URLへの接続に失敗した場合はMCPサービスの起動が失敗します。一方、モデル未指定、推論失敗、インデックス不一致など、接続後のデータベース初期化が失敗した場合はMCPプロセスが起動したままになります。`get_system_status` または `index_status` で原因を確認し、モデル名・次元・サーバの状態を修正してからMCPサーバを再起動してください。インデックス不一致の場合は、以下の手順でバックアップして再作成します。

切り替える場合は、同じプロジェクトを使う全サーバを停止し、設定された `storage.indexPath`（既定は `.search-docs/index`）をバックアップとして別の場所に移動してください。その後、新しいモデル設定でサーバを起動し、索引を再作成します。HTTPサーバを使う場合は `search-docs index rebuild --force` で再作成できます。元に戻す場合も全サーバを停止してからバックアップを戻してください。異なるバージョンのサーバを同じインデックスに同時接続しないでください。

## 既知の問題と修正内容

Docker MCP サーバの実装・動作確認で以下のバグを発見・修正しました（2026-04-14）：

### 1. entrypoint.sh - check_health の bare except バグ

**問題**: Python の `except:` が `exit(0)` の `SystemExit` をキャッチし、常に exit(1) で終了していた

**修正**: `except:` → `except Exception:` に変更

### 2. Dockerfile - libssl3 不足

**問題**: ランタイムイメージ (node:22-slim) に libssl.so.3 がなく、pyarrow/lancedb が動かなかった

**修正**: `apt-get install libssl3` をランタイムステージに追加

### 3. Dockerfile - db-engine/.venv 未作成

**問題**: db-engine の Python 依存関係用 .venv がビルドされておらず、uv run が権限エラーを起こしていた

**修正**: ビルドステージで `uv sync --project packages/db-engine` を追加、ランタイムにコピー＆権限付与

### 4. Dockerfile - UV_CACHE_DIR 権限エラー

**問題**: appuser が /home/appuser/.cache/uv を作れなかった

**修正**: `ENV UV_CACHE_DIR=/app/.cache/uv` を追加

### 5. server.ts - Docker 環境の IPv4/IPv6 バインドミスマッチ

**問題**: Docker 内で `localhost` が IPv6 (::1) に解決され、Express がIPv6のみにバインド。Node.js fetch は IPv4 で接続して失敗

**根本原因**:
```javascript
// Express のデフォルト動作
app.listen(port, 'localhost')  // → IPv6 (::1) にのみバインド

// Node.js fetch の動作
fetch('http://localhost:24280/health')  // → IPv4 (127.0.0.1) に接続
```

**修正**: Docker 環境検出時に `0.0.0.0` にバインドするよう変更。環境変数 `IS_DOCKER=true` で Docker 環境を識別し、Docker 外では従来通り `localhost` を使用（セキュリティ維持）

### 6. @parcel/watcher - Docker bind mountでinotifyイベント非伝播

**問題**: @parcel/watcher 2.5.1ではDocker bind mountのマウントポイント直下をsubscribeするとinotifyイベントが届かなかった

**修正**: @parcel/watcher 2.5.1 → 2.5.6 に更新

### 7. file-watcher.ts - extglobパターンによるイベント消失

**問題**: ignoreオプションの `**/*.!(md)` パターンがpicomatch→C++ regexで極端に遅延し、Docker環境でファイル変更イベントが事実上タイムアウトしていた

**修正**: extglobパターンを削除し、`.md`フィルタは既存の `shouldProcessFile()` に委譲

### 8. entrypoint.sh - Embedding管理のTypeScript統合（2026-04）

**変更**: Embeddingサーバ管理ロジックをシェルスクリプトからTypeScriptに移動（139行 → 28行）

**理由**:
- Embedding検出・起動・ヘルスチェックロジックをTypeScriptで統合管理
- `EmbeddingServerProcess`クラス（`packages/server/src/embedding/`）に集約
- entrypoint.shはモード分岐のみに専念

**影響**:
- `SEARCH_DOCS_DOCKER_EMBEDDING_URL` 環境変数は廃止
- Embedding管理の責務がTypeScript側に一元化

## GPU / CoreML アクセラレーション

### Docker内の制約

- **Docker内でMLX/CoreMLは不可**（LinuxKit VMの壁）
- Docker内は**CPU-only運用**。ruri-v3-30mは軽量なのでCPU実用的

### ホスト側Embeddingサーバ（推奨）

GPU/CoreMLアクセラレーションを利用したい場合は、ホスト側でEmbeddingサーバを起動してください：

```bash
# ホスト側でEmbeddingサーバを起動
search-docs embedding start

# Docker MCPサーバから接続（有限保持とログ確認の例は直接起動）
docker run --rm -i \
  --log-driver=json-file \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -v .:/workspace:ro \
  -v ./.search-docs:/workspace/.search-docs \
  -e EMBEDDING_URL=http://host.docker.internal:24281 \
  otolab/search-docs-mcp:latest
```

**アクセラレータ自動検出**（ONNX Runtime）:
- **Apple Silicon**: CoreMLExecutionProvider（445/724ノード対応）
- **NVIDIA GPU**: CUDAExecutionProvider
- **それ以外**: CPUExecutionProvider

**自動検出の仕組み**:
- Docker MCPサーバ起動時に `http://host.docker.internal:24281/health` を確認
- ホスト側のEmbeddingサーバが見つかれば自動接続
- 見つからなければDockerコンテナ内でローカルspawn起動（CPU-only）

**詳細**: [CLI コマンドリファレンス - embedding コマンド](./cli-reference.md#embedding-コマンド)

## リソース制限

```bash
# 単体利用時
docker run --memory=1g --cpus=1.5 --cpu-shares=512 ...

# 共有Embeddingサーバ
docker run --memory=1g --cpus=1.0 --cpu-shares=512 ...

# 軽量MCPサーバ（Embeddingサーバ共有時）
docker run --memory=512m --cpus=1.0 --cpu-shares=512 ...
```

## 技術的な詳細

### Embedding Server API

```
POST /encode
  Body: { "texts": ["text1", "text2"], "dimension": 256 }
  Response: { "vectors": [[0.1, ...], [0.2, ...]] }

GET /health
  Response: {
    "status": "ok",
    "model": "cl-nagoya/ruri-v3-30m",
    "vectorDimension": 256
  }
```

### データの永続化

- `.search-docs/` ディレクトリ（LanceDBインデックス）はボリュームマウント必須
- 設定ファイル `.search-docs.json` の読み取りもマウント必要

## 参考リンク

- [Docker MCP Toolkit 公式](https://docs.docker.com/ai/mcp-catalog-and-toolkit/toolkit/)
- [Docker MCP Catalog](https://docs.docker.com/ai/mcp-catalog-and-toolkit/catalog/)
- [docker/mcp-registry](https://github.com/docker/mcp-registry)
- [github/github-mcp-server](https://github.com/github/github-mcp-server) - Docker化の参考実装
- [MCP Server Best Practices (Docker)](https://www.docker.com/blog/mcp-server-best-practices/)

## 関連ドキュメント

- [システムアーキテクチャ](./architecture.md) - 全体構成
- [MCP統合ガイド](./mcp-integration.md) - Claude Code統合
- [ユーザーガイド](./user-guide.md) - 使い方全般

**設計文書**: [prompts/tasks/task34.docker-mcp-server-investigation.v1.md](../prompts/tasks/task34.docker-mcp-server-investigation.v1.md)
