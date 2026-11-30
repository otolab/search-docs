# CLI コマンドリファレンス

search-docs CLIツールの完全なコマンドリファレンスです。

## インストールと使用方法

### グローバルインストール

```bash
npm install -g @search-docs/cli
```

### npxで直接実行（インストール不要）

```bash
npx @search-docs/cli <command>
```

**注意**: 以下のコマンド例では `search-docs` を使用していますが、npxで実行する場合は `npx @search-docs/cli` に置き換えてください。

## 目次

- [グローバルオプション](#グローバルオプション)
- [server コマンド](#server-コマンド)
- [search コマンド](#search-コマンド)
- [index コマンド](#index-コマンド)
- [embedding コマンド](#embedding-コマンド)
- [config コマンド](#config-コマンド)
- [終了コード](#終了コード)

## グローバルオプション

すべてのコマンドで使用可能なオプションです。

```bash
search-docs [options] [command]
```

### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `-v, --version` | バージョン情報を表示 | - |
| `-c, --config <path>` | 設定ファイルのパス | `.search-docs.json` |
| `-h, --help` | ヘルプを表示 | - |

**注意**: `--config`オプションはグローバルオプションのため、コマンドの前に指定します。

```bash
# 正しい使い方
search-docs --config ./custom-config.json server start

# 誤った使い方
search-docs server start --config ./custom-config.json
```

### 使用例

```bash
# バージョン確認
search-docs --version

# ヘルプ表示
search-docs --help

# 特定のコマンドのヘルプ
search-docs server --help
```

## server コマンド

サーバの起動、停止、状態確認を行います。

### server start

サーバを起動します。

```bash
search-docs server start [options]
```

#### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--port <port>` | ポート番号 | 設定ファイルのポート |
| `--foreground, -f` | フォアグラウンドで起動（開発時） | `false` |
| `--ready-timeout <ms>` | Embedding readiness とサーバ起動確認の待ち時間 | 環境変数の値、または `600000` |
| `--log <path>` | サーバログのベースパス | なし |

#### 使用例

```bash
# バックグラウンドで起動（デフォルト）
search-docs server start

# フォアグラウンドで起動（開発時）
search-docs server start --foreground

# カスタムポートで起動
search-docs server start --port 24281

# ログファイルを指定して起動
search-docs server start --log .search-docs/server.log

# 初回モデル取得に時間がかかる環境で待ち時間を延長（ミリ秒）
search-docs server start --ready-timeout 900000

# カスタム設定ファイルを使用（グローバルオプション）
search-docs --config ./custom-config.json server start
```

サーバプロセスのログは、既定では `.search-docs/server.server.<PID>.<起動時刻>.<instance ID>.log` に出力されます。`server start` コマンド自身の記録は `.search-docs/server.cli.<PID>.<起動時刻>.<instance ID>.log` に分かれます。`--log` を指定すると、そのパスをベースにプロセス別ファイル名を作ります。`server status` で実際のサーバログパスを確認できます。各ファイルは 1 MiB ごとにローテーションし、現行ファイルと3世代を保持します。

#### 動作

1. 設定ファイルを読み込む
2. DocumentStorageを初期化
3. DBEngineを起動（Python worker）
4. ファイルウォッチャーを起動
5. IndexWorkerを起動
6. JSON-RPCサーバを起動
7. PIDファイルを作成（バックグラウンドモード時）

#### 注意事項

- すでにサーバが起動している場合はエラーになります
- デフォルトでバックグラウンド起動します（v1.0.1以降）
- フォアグラウンドモードは開発時に便利です
- 初回は Hugging Face から Embedding モデルを取得するため、起動に数分かかることがあります。既定の readiness 待ちは10分で、サーバ起動確認には追加で60秒の余裕を設けています。

### server stop

サーバを停止します。

```bash
search-docs server stop
```

#### オプション

なし（グローバルオプション`--config`は使用可能）

#### 使用例

```bash
# サーバを停止
search-docs server stop

# カスタム設定ファイルを指定（グローバルオプション）
search-docs --config ./custom-config.json server stop
```

#### 動作

1. PIDファイルからプロセスIDを取得
2. プロセスにSIGTERMシグナルを送信
3. プロセスの終了を待機（最大10秒）
4. PIDファイルを削除

#### 注意事項

- サーバが起動していない場合はエラーになります
- 強制終了が必要な場合は`kill -9 <PID>`を使用してください

### server status

サーバの状態を確認します。

```bash
search-docs server status
```

#### オプション

なし（グローバルオプション`--config`は使用可能）

#### 使用例

```bash
# サーバの状態を確認
search-docs server status

# カスタム設定ファイルを指定（グローバルオプション）
search-docs --config ./custom-config.json server status
```

#### 出力例

```
Server Status
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Status:  Running
PID:     12345
Port:    24280
Project: my-project
Started: 2025-01-30T12:00:00.000Z
```

#### 表示項目

- **Status**: `Running` または `Not running`
- **PID**: プロセスID
- **Port**: 待ち受けポート番号
- **Project**: プロジェクト名
- **Started**: 起動日時

### server restart

サーバを再起動します。

```bash
search-docs server restart [options]
```

#### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--port <port>` | ポート番号 | 設定ファイルのポート |
| `--foreground, -f` | フォアグラウンドで起動（開発時） | `false` |
| `--log <path>` | ログファイルのパス | なし |

#### 使用例

```bash
# サーバを再起動（バックグラウンド）
search-docs server restart

# フォアグラウンドで再起動
search-docs server restart --foreground

# カスタムポートで再起動
search-docs server restart --port 24281
```

#### 動作

1. サーバを停止（`server stop`）
2. 1秒待機
3. サーバを起動（`server start`）

#### 注意事項

- 設定ファイルを変更した場合は再起動が必要です

## search コマンド

文書を検索します。

```bash
search-docs search <query> [options]
```

### 引数

| 引数 | 必須 | 説明 |
|-----|------|------|
| `<query>` | ✓ | 検索クエリ |

### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--limit <n>` | 最大結果数 | `10` |
| `--depth <depth>` | 最大深度（0=文書全体のみ、1=章まで、2=節まで、3=項まで） | すべて |
| `--format <format>` | 出力形式（text, json） | `text` |
| `--clean-only` | Dirtyセクションを除外 | `false` |
| `--preview-lines <n>` | text出力のプレビュー最大行数 | `5` |
| `--include-path <path>` | 検索対象に含めるドキュメントパス（前方一致、繰り返し可） | なし |
| `--exclude-path <path>` | 検索対象から除外するドキュメントパス（前方一致、繰り返し可） | なし |
| `--server <url>` | サーバURL | 設定ファイルのURL |

`--preview-lines` は text 出力の本文プレビューにのみ適用されます。`--format json` は検索 API の `SearchResponse` をそのまま出力します。

### 使用例

```bash
# 基本的な検索
search-docs search "Vector検索"

# 結果数を指定
search-docs search "Vector検索" --limit 20

# depth 1まで検索（文書全体と章）
search-docs search "Vector検索" --depth 1

# depth 2まで検索（文書全体、章、節）
search-docs search "Vector検索" --depth 2

# JSON形式で出力
search-docs search "Vector検索" --format json

# Cleanなセクションのみ検索
search-docs search "Vector検索" --clean-only

# プレビュー行数とパスフィルタを指定
search-docs search "Vector検索" --preview-lines 10 --include-path docs/ --exclude-path docs/internal/

# 複数のパスを含める（同じオプションを繰り返し指定）
search-docs search "Vector検索" --include-path docs/ --include-path README.md

# 別のサーバに接続
search-docs search "Vector検索" --server http://localhost:24281
```

### 出力形式

#### テキスト形式（デフォルト）

```
検索結果: 42件
処理時間: 123ms

---
📄 「概要」(第1章)
   docs/README.md
   42-68行目 | 1位/42件 | id: ... | indexStatus: latest

   ローカル文書検索システム - Markdown文書に対する
   Vector検索機能を提供します...

💡 検索のヒント:
   - 結果は関連性順（上位ほど関連性が高い）
   - 件数調整: search-docs search "..." --limit 20
   - JSON出力: search-docs search "..." --format json
```

#### JSON形式

```json
{
  "results": [
    {
      "id": "...",
      "documentPath": "docs/README.md",
      "documentHash": "abc123...",
      "heading": "概要",
      "depth": 1,
      "content": "...",
      "score": 0.95,
      "isDirty": false,
      "tokenCount": 150,
      "startLine": 42,
      "endLine": 68,
      "sectionNumber": [1, 2, 1]
    }
  ],
  "total": 42,
  "took": 123
}
```

**フィールド説明**:
- `documentPath`: 文書のパス
- `heading`: セクションの見出し
- `depth`: セクションの深度（0-3）
- `content`: セクションの本文
- `score`: 検索スコア（0-1、高いほど関連性が高い）
- `isDirty`: セクションが最新でない場合 `true`
- `startLine`: セクションの開始行番号 (v1.0.4以降)
- `endLine`: セクションの終了行番号 (v1.0.4以降)
- `sectionNumber`: セクション番号の配列 (v1.0.4以降、例: `[1, 2, 1]` は「第1章 > 第2節 > 第1項」)

### depthについて

depthは文書の分割階層を表します：

- **depth 0**: 文書全体
- **depth 1**: 第1レベルの見出し（# 見出し）
- **depth 2**: 第2レベルの見出し（## 見出し）
- **depth 3**: 第3レベルの見出し（### 見出し）

より深いdepthほど詳細な情報が得られます。

## index コマンド

インデックスの管理を行います。

### index recreate / index purge

`index recreate` は既存インデックスを削除し、設定された文書から同期的に作り直します。`index purge` は削除後に空の DB を初期化します。purge 自体は索引化しませんが、サービスの再起動後に通常の監視によって再び索引化されます。初期化には設定済みの embedding サービスが必要です。両方とも確認オプションが必要です。

再構築は外部文書、境界を判定できない extglob・エスケープ、および探索結果が空の設定を削除前に拒否します。

```bash
search-docs index recreate --confirm-isolated
search-docs index purge --confirm-isolated
```

実行前に、対象が専用領域であること、旧版・他ホストを含む全アクセスが停止していること、処理中にパスやマウントを変更しないことを確認してください。標準配置以外や判別できない対象は拒否します。完了の保証、対象外の設定、失敗時の復旧手順は[利用者ガイド](user-guide.md#4-インデックスの管理)を参照してください。

### index rebuild

インデックスを再構築します。

```bash
search-docs index rebuild [paths...] [options]
```

#### 引数

| 引数 | 必須 | 説明 |
|-----|------|------|
| `[paths...]` | - | 再構築するファイルパス（省略時は全文書） |

#### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--force` | 強制的に再インデックス（ハッシュチェック無視） | `false` |
| `--server <url>` | サーバURL | `http://localhost:24280` |

#### 使用例

```bash
# 全文書を再構築
search-docs index rebuild

# 特定のファイルのみ再構築
search-docs index rebuild docs/README.md AGENTS.md

# 強制的に全て再インデックス
search-docs index rebuild --force

# 特定のファイルを強制再インデックス
search-docs index rebuild docs/README.md --force
```

#### 動作

1. 指定されたファイル（または全文書）を取得
2. 各ファイルについて：
   - ファイル内容を読み込む
   - ハッシュを計算
   - 既存のハッシュと比較（`--force`時はスキップ）
   - 変更がある場合、または`--force`の場合：
     - 既存セクションを削除
     - Markdownを解析
     - セクションに分割
     - ベクトル化
     - インデックスに保存
3. 処理結果を表示

#### 出力例

```
Rebuilding index...
Target: All documents
Mode: Smart rebuild (skip unchanged files)

✓ Index rebuild completed
  Documents processed: 152
  Sections created: 1018
```

#### 注意事項

- `--force`を使用すると全てのセクションが再作成されるため時間がかかります
- 大量の文書がある場合、初回のインデックス作成には時間がかかります

### index status

インデックスの状態を確認します。

```bash
search-docs index status [options]
```

#### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--server <url>` | サーバURL | `http://localhost:24280` |
| `--format <format>` | 出力形式（text, json） | `text` |

#### 使用例

```bash
# インデックスの状態を確認
search-docs index status

# JSON形式で出力
search-docs index status --format json
```

#### 出力例（テキスト形式）

```
Index Status
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Server:
  Version:    0.1.0
  Uptime:     1h 51m 33s
  PID:        80204

Index:
  Documents:  152
  Sections:   1018
  Dirty:      0

Worker:
  Running:    Yes
  Processing: 0
  Queue:      0
```

#### 表示項目

**Server**:
- Version: サーバのバージョン
- Uptime: 稼働時間
- PID: プロセスID

**Index**:
- Documents: インデックス化された文書数
- Sections: セクション数
- Dirty: Dirty状態のセクション数

**Worker**:
- Running: ワーカーが実行中か
- Processing: 現在処理中のタスク数
- Queue: キューに残っているタスク数

## embedding コマンド

Embeddingサーバの起動・停止・状態確認を行います。

Embeddingサーバはプロジェクト横断で共有利用できるため、PIDとログは `~/.search-docs/` に配置されます（プロジェクトごとの `.search-docs/` ではありません）。ホスト側でGPU/CoreMLアクセラレーションを利用したい場合や、複数プロジェクトでEmbeddingモデルを共有したい場合に便利です。

### embedding start

Embeddingサーバをデーモン起動します。

```bash
search-docs embedding start [options]
```

#### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--port <port>` | ポート番号 | `24281` |
| `-f, --foreground` | フォアグラウンドで起動（開発時） | `false` |
| `--runtime <runtime>` | ランタイム（`onnx` または `torch`） | `onnx` |
| `--dimension <dim>` | ベクトル次元数 | `256` |
| `--ready-timeout <ms>` | readiness 待ちの上限（ミリ秒） | 環境変数の値、または `600000` |

#### 使用例

```bash
# バックグラウンドで起動（デフォルト）
search-docs embedding start

# フォアグラウンドで起動（開発時）
search-docs embedding start --foreground

# カスタムポートで起動
search-docs embedding start --port 24282

# torchランタイムで起動
search-docs embedding start --runtime torch

# readiness の待ち時間を15分にする
search-docs embedding start --ready-timeout 900000
```

`torch` を選択すると、uv が PyTorch と sentence-transformers を追加で用意します。初回は依存パッケージとモデルの取得に時間とディスク容量が必要です。既定の `onnx` ではこれらを追加しません。

#### 動作

1. 既存サーバがないことを確認
2. ポートの空き状況を確認
3. `uv --project <db-engine> run python embedding_server.py` で起動（torch の場合は `--extra torch` を指定）
4. `/ready` エンドポイントでReadiness待ち（既定10分。`--ready-timeout` または `SEARCH_DOCS_EMBEDDING_READY_TIMEOUT_MS` で変更。旧サーバは `/health` にフォールバック）
5. LISTENプロセスが今回の起動識別子を持つことを確かめ、ポート別PIDファイル（`~/.search-docs/embedding-<port>.pid`）を保存

#### アクセラレータ自動検出

ONNX Runtimeのアクセラレータを自動検出します：

- **Apple Silicon**: CoreMLExecutionProvider（445/724ノード対応）
- **NVIDIA GPU**: CUDAExecutionProvider
- **それ以外**: CPUExecutionProvider

#### モデルパス自動解決

以下の優先順で探します：

1. Docker内蔵パス（`/app/.cache/models/ruri-v3-30m-onnx`）
2. Hugging Face Hub の標準キャッシュ
3. キャッシュにない場合は `sirasagi62/ruri-v3-30m-ONNX` から自動ダウンロード

#### 注意事項

- 起動前にstale PIDファイルとポート競合を診断します。HTTP診断は `127.0.0.1` と `::1` の両方を候補にします
- `/health` が応答する外部サーバを検出した場合は、PIDファイルを作らず外部サーバとして案内します
- readiness の応答だけでは今回の起動元を証明できません。LISTEN PID とコマンドラインの起動識別子を照合できない場合は登録せず、応答したサーバには触れません
- 起動識別子は起動元との対応を確かめる目印であり、同一ユーザーの悪意あるプロセスに対する認証情報ではありません。照合できない OS / 権限環境では管理 PID を登録しません。また、PID 再利用や所有者の入れ替わりは検出しますが、照合直後から OS に signal を渡すまでの競合を完全には排除できません
- IPv6専用サーバを検出した場合はURLを `http://[::1]:<port>` 形式で表示します
- すでにsearch-docs管理下のサーバが起動している場合はエラーになります
- 初回は Hugging Face からモデルを取得するため、ネットワーク速度に応じて数分かかることがあります。起動前に取得するには `search-docs embedding download` を実行してください
- デーモンの準備待ちを Ctrl-C または SIGTERM で中断すると、この起動で生成したプロセスの回収を試み、失敗した場合はエラーを表示します。Unix では同じプロセスグループを対象とします。Windows では `taskkill /T` の結果と launcher の終了を確認しますが、個々の子孫の終了は確認できません。起動完了後は通常の `embedding stop` で停止してください
- PID ファイルの公開と中断が競合し、公開が成功した場合は起動を完了します。表示を確認し、停止する場合は `embedding stop` を実行してください
- PID 公開後に launcher の異常終了を検出した場合は起動失敗を表示し、公開済みの PID ファイルを残します。別プロセスを誤停止しないよう、この段階ではプロセスツリーを追加で kill しません。再試行や停止の前に状態を確認してください
- 起動直後は LISTEN や PID ファイルの作成前のため、別の `embedding stop --port` では対象を特定できない場合があります
- ログは `~/.search-docs/embedding.log` に出力されます

### embedding download

Embeddingモデルを Hugging Face の標準キャッシュへ事前取得します。サーバは起動しません。`--runtime` を省略すると ONNX 用の `sirasagi62/ruri-v3-30m-ONNX` を取得し、`--runtime torch` では `cl-nagoya/ruri-v3-30m` を取得します。`--model <repo>` を指定すると取得する Hugging Face リポジトリを変更できます。

```bash
# 既定のONNXモデルを取得
search-docs embedding download

# torchモデルを取得
search-docs embedding download --runtime torch

# Hugging Faceリポジトリを指定して取得
search-docs embedding download --model org/model-repository
```

### Readiness timeout の環境変数

`SEARCH_DOCS_EMBEDDING_READY_TIMEOUT_MS` は embedding 起動時の readiness 待ち時間をミリ秒で指定します。既定値は `600000`（10分）です。`embedding start` と `server start`／`server restart` で共通して使われ、コマンドの `--ready-timeout <ms>` が設定されている場合はそちらを優先します。`server start` の外側の起動確認には readiness 待ちの後に60秒を加えます。

### embedding stop

Embeddingサーバを停止します。

```bash
search-docs embedding stop [options]
```

#### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--port <port>` | 停止対象のポート番号。PIDファイルがない外部サーバにも使用 | 一意な管理記録があればそのport。複数または判別不能な記録があれば指定必須。記録のない外部サーバを停止する場合も明示指定が必要 |
| `--force` | SIGKILL（Windowsは `taskkill /F`）で直ちに停止 | `false` |

#### 使用例

```bash
# 管理記録が一つの場合は、記録されたサーバを停止
search-docs embedding stop

# PIDファイルなしの外部サーバを停止（対象を明示）
search-docs embedding stop --port 24281

# 応答しないサーバをSIGKILLで停止
search-docs embedding stop --port 24281 --force
```

#### 動作

1. 一意な PID 管理記録の port（または明示した `--port`）とポート所有 PID を確認
2. 通常停止では PID・ポート所有者・起動識別子を照合し、管理対象と確認できたプロセスだけにSIGTERMを送信（`--force` はSIGKILL）
3. プロセス終了・ポート解放・`/health`不通を確認
4. 検証に成功した場合のみ対象ポートのPIDファイルを削除

#### 注意事項

- PIDファイルがない場合、既定ポートへの暗黙の停止は行いません。外部サーバを停止するには `--port` を明示してください
- ポート別 PID ファイルを使うため、異なるポートのサーバを同時に管理できます。管理記録が複数ある場合、引数なしの `stop` / `status` は対象を選べないため `--port` を指定してください
- 旧 `~/.search-docs/embedding.pid` は状態確認と読み取りに使えますが、誤ったプロセスを記録している可能性があるため、通常 `stop` はその PID を所有者とみなしません。停止する場合は対象を確認したうえで `embedding stop --port <port>` を明示してください
- 通常停止で起動識別子や LISTEN owner を取得できない場合、PID 再利用などを避けるため kill を拒否します。`--force` もこの所有権確認を省略しません
- 外部プロセスを停止する場合は警告を表示します
- 停止後検証に失敗した場合はエラーになり、PIDファイルを残します

### embedding status

明示的な外部 provider を設定している場合は、その provider の API に推論リクエストを送り、返却次元を確認します。ローカル PID の診断・修復は行いません。詳細は [外部 embedding provider](user-guide.md#外部-embedding-provider) を参照してください。

Embeddingサーバの状態を確認します。

```bash
search-docs embedding status [options]
```

#### オプション

| オプション | 説明 | デフォルト |
|-----------|------|-----------|
| `--port <port>` | 確認するポート番号 | PID記録が一意ならそのport。複数または対象を特定できない記録があれば `--port` が必要。記録がなければ `24281` |
| `--verbose` | 各チェック結果と診断情報を表示 | `false` |
| `--repair` | stale PIDファイルを削除して再確認 | `false` |
| `--probe` | `/api/embed`（失敗時 `/encode`）で実際の推論を確認 | `false` |
| `--timeout <ms>` | HTTPチェックのタイムアウト（ミリ秒） | `3000` |

#### 使用例

```bash
# サーバの状態を確認
search-docs embedding status

# PID/ポート/health/readinessを含む詳細診断
search-docs embedding status --verbose

# 実際の推論パスも確認
search-docs embedding status --verbose --probe --timeout 5000

# stale PIDファイルを削除して再確認
search-docs embedding status --verbose --repair
```

#### 出力例

```
Embedding server: degraded
  Port: 24281
  URL: http://127.0.0.1:24281
  Model: cl-nagoya/ruri-v3-30m
  Dimension: 256
  Liveness: degraded (23ms)
  Readiness: not ready
  Self probe: failed (42ms at 2026-09-04T06:00:00Z)
  PID: 45678

Checks:
  pid_file: ok — PID 45678, port 24281
  pid_alive: ok — PID 45678 is alive
  port_listening: ok — port 24281 is listening
  port_owner: ok — owner PID 45678 matches PID file
  health: ok — liveness degraded (23ms)
  readiness: failed — not ready (HTTP 503, 3 consecutive failures)
  embed_probe: failed — HTTP 500
  metadata_match: ok — PID metadata matches /health

Suggestion:
  - livenessは応答していますが推論パスまたは自己probeが失敗しています。embedding.logを確認してください。
```

#### 表示項目

- **Status**: `healthy`、`starting`、`unhealthy`、`degraded`、`stale_pid`、`orphan_process`、`port_conflict`、`not_running`
- **PID**: プロセスID（外部サーバやstale PIDも明示）
- **Port**: 待ち受けポート番号
- **Model**: モデル名
- **Dimension**: ベクトル次元数
- **Started**: 起動日時
- **Log**: ログファイルのパス
- **Checks**（`--verbose`）: PID、LISTEN、所有PID、liveness、readiness、metadata、embed probe

Embeddingサーバは自己probeを45秒間隔で実行します。`GET /health` はプロセスとモデルのliveness、`GET /ready` は直近probe成功のreadinessを表します。自己probeは直近結果を優先するため、失敗1回目からreadinessを503にします（現行仕様の閾値は1）。`GET /health?deep=1` はリクエスト時に同期probeを実行します。

### Docker MCPサーバからの利用

Docker内のMCPサーバは、`host.docker.internal:24281` 経由でホスト側のEmbeddingサーバを自動検出します。ホスト側でEmbeddingサーバを起動しておくだけで、Docker MCPサーバが自動的に接続します。

```bash
# ホスト側でEmbeddingサーバを起動
search-docs embedding start

# Docker MCPサーバを起動（自動的にホスト側のEmbeddingサーバを検出）
docker run --rm -i \
  --log-driver=json-file \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  -v .:/workspace:ro \
  -v ./.search-docs:/workspace/.search-docs \
  otolab/search-docs-mcp:latest
```

Docker MCPのアプリログはstderrからlogging driverへ渡ります。この例では `json-file` の保持量を制限していますが、`--rm` によって終了後にコンテナとログが削除されます。終了後もログを読む場合は[Docker構成ガイド](./docker-deployment.md)を参照してください。Docker MCP Toolkitのgateway経由は別の起動経路で、driverの保持設定は[Docker構成ガイド](./docker-deployment.md)に記載した未検証範囲です。

詳細は [Docker構成](./docker-deployment.md) を参照してください。

## config コマンド

設定ファイルの管理を行います。

### config init

設定ファイルを初期化します。生成先は `.search-docs/config.json` です。

```bash
search-docs config init [options]
```

#### オプション

| オプション | 説明 |
|-----------|------|
| `--port <port>` | サーバポート番号（省略時はランダム） |
| `--project-root <path>` | プロジェクトルート（デフォルト: カレントディレクトリ） |
| `--force, -f` | 既存ファイルを上書き |

#### 動作

- 既存の設定ファイル（`.search-docs/config.json`、`.search-docs.json`、`search-docs.json`）がある場合、`--force` を指定しなければ既存設定を変更せず、情報メッセージを表示して終了します。
- `--force` を指定した場合は、生成先の `.search-docs/config.json` を上書きします。

## 終了コード

CLIコマンドは以下の終了コードを返します：

| コード | 意味 |
|-------|------|
| `0` | 成功 |
| `1` | エラー（一般的なエラー） |
| `2` | 使用方法のエラー（無効な引数など） |

## 環境変数

- `SEARCH_DOCS_CONFIG`: グローバルな `--config` オプションの設定ファイルパス
- `SEARCH_DOCS_EMBEDDING_READY_TIMEOUT_MS`: Embedding readiness の待ち時間（ミリ秒、既定: `600000`）

## 関連ドキュメント

- [ユーザーガイド](./user-guide.md) - 基本的な使い方
- [クイックスタート](./quick-start.md) - 5分で試す
- [MCP統合ガイド](./mcp-integration.md) - Claude Code統合
