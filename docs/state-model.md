# 内部状態モデル

search-docs は複数のプロセスとコンポーネントにまたがる状態を管理している。このドキュメントでは、各状態の定義・遷移条件・依存関係を整理する。

## 状態の全体像

| 層 | 状態 | 値 | 所在 |
|----|------|-----|------|
| MCP | SystemState | NOT_CONFIGURED / RUNNING | MCPサーバプロセス |
| Watcher | writerState | sleeping / claiming / watching | MCPサーバプロセス（in-process WatcherProcess） |
| DB | connectionState | disconnected / connecting / initializing_model / ready / error | MCPサーバプロセス（in-process DBEngine） |
| Worker | IndexWorker | isRunning × isProcessing | MCPサーバプロセス（in-process WatcherProcess） |
| Worker | FileWatcher | 起動 / 停止 | MCPサーバプロセス（in-process WatcherProcess） |
| Worker | StartupSyncWorker | isSyncing | MCPサーバプロセス（in-process WatcherProcess） |
| Embedding | EmbeddingServerProcess | detecting → ready / error | MCPサーバプロセス（in-process） |

## プロセス構成と状態の所在

```
MCPサーバプロセス (stdio)
│  SystemState を管理
│  ServerManager で関連プロジェクトへのURL接続を管理
│
├─ in-process: SearchDocsServer (read-only)
│   connectionState を参照
│   GetStatusResponse を構築
│
├─ in-process: WatcherProcess (write)
│   writerState を管理
│   │
│   ├─ FileWatcher (subscription, master時のみ起動)
│   ├─ IndexWorker (isRunning, isProcessing, master時のみ起動)
│   └─ StartupSyncWorker (isSyncing, master時のみ起動)
│
├─ in-process: DBEngine
│   connectionState を管理
│   └─ subprocess: Pythonワーカー
│
└─ in-process: EmbeddingServerProcess
    外部検出 or ローカルspawn → URL確定
    └─ subprocess: Embeddingサーバ (HTTP, 共有可能)
```

MCPサーバは**SearchDocsServerをin-processで直接保持**します。HTTPデーモンのspawnは不要です。`server start` CLIコマンドは引き続きHTTPサーバとしてSearchDocsServerをexposeする用途で存続します。

## 保存先の協調ロック

標準配置の `.search-docs-maintenance` は、同じ保存先を使う search-docs プロセス間で共有利用、初期化、破壊的保守を調停する。起動時に cache が空なら shared 登録前に排他を取り、marker 下で初期化する。既存 cache は DB worker を開く前に shared 登録し、DB 構造を read-only で確認する。初期化中の DB、identity のない既存 DB、必須 table / schema を確認できない DB は通常 writer に渡さない。

| 状態 | 取得・作成する処理 | 保護するもの | 残った場合 |
|------|--------------------|--------------|------------|
| `gate` | shared 登録または exclusive 取得の短時間取得 | `users` 登録と `exclusive` 取得の競合を防ぐ | 自動解除せず、通常利用と保守を拒否する |
| `users/<UUID>` | DB を読む通常サービスの接続時に登録 | 利用中に bootstrap / 破壊的保守が始まらないようにする | `exclusive` は登録が残る間 busy を返す |
| `exclusive` | 新規 DB の初期化、purge、recreate、force-repair などで取得 | 初期化・破壊的変更中に通常利用や別の初期化が始まらないようにする | 自動解除せず、有限時間待機の後も残れば手動復旧を要する |
| `incomplete` | 初期化・変更より前に fsync して作成 | 中断状態の DB を通常利用・writer 選挙へ渡さない | 通常利用を拒否する `UNSTABLE` ラッチ。状態確認なしに削除しない |

新規 bootstrap は `users` が空のときだけ `exclusive` を取得する。すでに DB を使うプロセスがあれば busy を返す。並列 bootstrap は先行処理の完了を最大30秒待ち、排他解除後に DB を読み直す。待機が切れた場合や `incomplete` が残る場合は、自動回収しない。

管理領域と `gate` / `users` / `exclusive` / `incomplete` の作成・解除では、該当する親ディレクトリを fsync する。`incomplete` は DB の read-only 検証後に削除してから、管理領域を fsync する。同期結果が不明なら marker または lock を残す側に倒す。

通常 write が `UNSTABLE` に拒否された writer は監視・索引処理を止める。処理中の IndexRequest は `failed` にせず `processing` のまま残し、安定後に再選出された writer が `pending` に戻して再処理する。周期 optimize / pruning は通常 write の一部で、独立した `UNSTABLE` 遷移は行わない。

`bootstrap` や永続 `write-admission` lock のような別状態は作らない。`exclusive` と `incomplete` が担う排他・停止後の安全ラッチと重なり、強制終了時に追加の残存物と復旧手順を増やすためである。旧版の `admission` ディレクトリは現行版では参照しない。

SIGKILL、電源断、kernel crash で残った lock / marker は自動回収しない。管理領域の所在、停止中のプロセスと Python 子プロセス、保存先を確認して手動復旧する手順は利用者向けガイドを参照する。

## 各状態の詳細

### 1. SystemState（MCP層）

MCPサーバが自身の動作モードを決定するための状態。

```
┌──────────────────┐
│  NOT_CONFIGURED  │  設定ファイルなし
└──────┬───────────┘
       │ init実行
       │ (設定ファイル作成)
       ▼
  ┌─────────┐
  │ RUNNING  │  設定あり、サーバ稼働中（in-process）
  └─────────┘
```

**定義**: `packages/mcp-server/src/state.ts` L14

- **NOT_CONFIGURED**: `ConfigLoader.resolve()` で設定ファイルが見つからない
- **RUNNING**: 設定ファイルが存在し、in-processでSearchDocsServerが稼働中

**判定**: `detectSystemState(cwd)` が起動時に実行。設定ファイルが存在する場合、`createService()` でin-processのSearchDocsServerインスタンスを作成し、RUNNING状態になります。

**変更点（v1.9.0以降）**:
- `CONFIGURED_SERVER_DOWN` 状態を削除（in-process化により不要）
- 設定ファイルが存在すればin-processで起動するため、サーバダウン状態は発生しません

### 2. writerState（Watcher層）

Heartbeatテーブルによる調停で、複数プロセス間から1つだけがmasterとなる。

```
                ┌──────────┐
          ┌─────│ sleeping  │◀────────────────┐
          │     └──────────┘                  │
          │       masterなし                   │ readback失敗
          │       or master期限切れ             │ or master喪失確認
          ▼                                   │
     ┌──────────┐                        ┌──────────┐
     │ claiming  │──readback成功──────▶│ watching  │
     └──────────┘                        └──────────┘
       jitter待ち → claim書込み             FileWatcher起動
       → readback待ち                      IndexWorker起動
                                           heartbeat定期更新
```

**定義**: `packages/server/src/watcher/watcher-process.ts` L37

- **sleeping**: 他のプロセスがmasterのため待機。`MASTER_CHECK_INTERVAL_MS`(45秒)ごとにmaster確認
- **claiming**: master権限の獲得を試行中。jitter(最大5秒) → claim書込み → readback待ち(4秒)
- **watching**: master権限を獲得。FileWatcher・IndexWorker・StartupSyncWorkerが起動。`HEARTBEAT_INTERVAL_MS`(20秒)ごとにheartbeat更新。LanceDBの一時的なcommit競合は最大5試行（50→100→200ms、以降200ms上限）で再試行し、更新失敗後も自分がmasterであればwatchingを維持する

**master期限**: `MASTER_TIMEOUT_MS`(120秒)。この間heartbeatが更新されないとmasterは期限切れとみなされる。

同一 watcher 内では、同じ文書パスの索引処理・更新・削除を到着順に実行する。通常停止では処理中の操作を待ってから master 権限を解放する。新しい master は、前の処理で残った `processing` リクエストを `pending` に戻して再試行する。

MCP の通常終了とサービス再作成でもこの停止を待つ。監視で受信済みの debounce 中イベントは、通常停止時に処理してから権限を解放する。処理が完了しない場合、通常停止も待ち続ける。所有権喪失時は新たな処理を止めるため、未配送イベントは破棄する。

削除イベントの処理に失敗した場合、停止は後始末を行ったうえでエラーを返す。削除通知は現状では永続化されず、再起動時に失敗した削除を自動的に再試行する保証はない。

heartbeat は保存操作を fence しない。期限切れ後に旧 writer が復帰した場合や、停止時に既に DB に送られた操作が後から完了した場合、新旧 writer の書き込みが重なり得る。このため、プロセス間で削除後の旧索引や文書コピーの復活を完全には防げない。通常停止時の順序も、権限が待機中に失効せず処理が完了することが前提となる。

### 3. connectionState（DB層）

DBEngine（TypeScript）がPythonワーカープロセスの接続状態を管理する。

```
 ┌──────────────┐   connect()    ┌────────────┐
 │ disconnected  │──────────────▶│ connecting  │
 └──────────────┘                └─────┬──────┘
       ▲                               │ ping成功
       │ disconnect()                  ▼
       │                     ┌───────────────────┐
       ├─────────────────────│ initializing_model │
       │                     └────────┬──────────┘
       │                              │ initModel成功
       │                              ▼
       │                        ┌─────────┐
       ├────────────────────────│  ready   │
       │                        └─────────┘
       │
       │                        ┌─────────┐
       └────────────────────────│  error   │
                                └─────────┘
                           接続失敗 or モデル初期化失敗
```

**定義**: `packages/db-engine/src/typescript/index.ts` L217

- **disconnected**: 初期状態。Pythonワーカー未起動
- **connecting**: Pythonワーカーを起動し、pingに応答するまで待機（最大60秒）
- **initializing_model**: Ruri埋め込みモデルの初期化中
- **ready**: クエリ受付可能。`waitForConnection()` のPromiseが解決される
- **error**: 接続またはモデル初期化に失敗。`waitForConnection()` のPromiseが拒否される

**参照**: `SearchDocsServer.checkDatabaseConnection()` がリクエストごとに確認し、未準備時はエラーメッセージを返す。

### 4. IndexWorker

**定義**: `packages/server/src/worker/index-worker.ts` L27-28

- **isRunning**: ワーカーが起動中か（定期実行タイマーが動作中）
- **isProcessing**: 現在リクエストを処理中か（処理中は次の定期実行をスキップ）

WatcherProcessが `watching` に遷移すると `start()` で起動、`sleeping` に遷移すると `stop()` で停止。

### 5. FileWatcher

**定義**: `packages/server/src/discovery/file-watcher.ts` L28

`@parcel/watcher` のsubscriptionの有無で起動/停止を表す。WatcherProcessのwriterStateと連動。

### 6. StartupSyncWorker

**定義**: `packages/server/src/worker/startup-sync-worker.ts` L17-18

- **isSyncing**: 初回起動時のファイルスキャン・インデックスリクエスト作成が実行中か

WatcherProcessが `watching` に遷移した直後に1回だけ実行される。

### 7. EmbeddingServerProcess

**定義**: `packages/server/src/embedding/embedding-server-process.ts`

bin/server.ts が最初に起動するコンポーネント。Embeddingサーバの検出またはローカル起動を行い、確定したURLをDBEngineに渡す。

```
 ┌───────────┐
 │ detecting  │  外部サーバを順に探索
 └─────┬─────┘
       │ 見つかった → external = true
       ├────────────────────▶ ready (external)
       │
       │ 見つからなかった
       ▼
 ┌───────────┐
 │ starting   │  ローカルプロセスをspawn
 └─────┬─────┘
       │ GET /health 成功
       ▼
     ready (local)
```

検出順序:
1. `EMBEDDING_URL`（失敗時は停止）、または設定の `indexing.embeddingUrl`（失敗時は次へ）
2. URL未指定の場合 `http://127.0.0.1:{port}`（ローカルの共有サーバ）
3. `http://search-docs-embedding:24281`（Docker Composeサービス）
4. `http://host.docker.internal:{port}`（ホスト側サーバ）
5. ローカル起動（`embedding_server.py` をspawn）

## 起動シーケンス

```
時間軸 ──────────────────────────────────────────────────────▶

MCPサーバ起動
│
├─ detectSystemState(cwd)
│    設定ファイル確認
│    → NOT_CONFIGURED または RUNNING準備
│
├─ (RUNNING準備の場合) createService()
│    │
│    ├─ EmbeddingServerProcess.start()
│    │    外部検出 or ローカルspawn → URL確定
│    │
│    ├─ SearchDocsServer作成・起動
│    │    DBEngine.connect(embeddingUrl) [バックグラウンド]
│    │    connectionState: disconnected → connecting
│    │
│    ├─ WatcherProcess作成・起動
│    │    DBEngine.waitForConnection() 待ち
│    │
│    │    ... Pythonワーカー起動 ...
│    │    connectionState: connecting → initializing_model → ready
│    │
│    │    WatcherProcess: DB接続完了
│    │    writerState: sleeping
│    │    checkAndClaimMaster()
│    │    writerState: sleeping → claiming → watching
│    │
│    │    (master獲得の場合)
│    │    FileWatcher.start()
│    │    IndexWorker.start()
│    │    StartupSyncWorker.startSync()
│    │
│    └─ ServiceInstances返却
│
├─ SystemState: RUNNING
│
└─ MCPツール利用可能（in-processで即座に実行）
```

**変更点（v1.9.0以降）**:
- HTTPデーモンのspawnが不要に（in-process化）
- healthCheck待ちが不要に（同一プロセス内で直接実行）
- 起動が高速化（プロセス間通信のオーバーヘッドなし）

## 状態公開API

`GetStatusResponse`（`packages/types/src/api.ts` L131）を通じて、JSON-RPCサーバが内部状態を公開する。

```typescript
{
  server: {
    version, uptime, pid, syncing,  // SearchDocsServer
    requests: { total, search, ... }
  },
  database: {
    connectionState,                 // DBEngine.connectionState
    connectionError?
  },
  index: {
    totalDocuments, totalSections,   // DBEngine.getStats()
    dirtyCount
  },
  worker: {
    running,                         // WatcherProcess → IndexWorker.isRunning
    processing, queue                // DBEngine.countIndexRequests()
  },
  watcher?: {
    state,                           // WatcherProcess.writerState
    writerId                         // WatcherProcess.writerId
  }
}
```

MCPツール（`get_system_status`, `index_status`）はこのAPIを呼び出して状態を表示する。
