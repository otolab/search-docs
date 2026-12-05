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

複数起動の考え方、`UNSTABLE` 状態、機能ごとの扱いの全体像は [multi-server-coordination.md](./multi-server-coordination.md) を参照する。この節は lock と marker の詳細を扱う。

複数の search-docs サーバは疎結合で、それぞれ自身の整合性と失敗からの復帰を管理する。他サーバを kill / fence したり、その後始末を引き受けたりしない。通常の write / index は heartbeat で選ばれた singleton writer が行い、例外的保守・構造変更は独立した保守 lock と `UNSTABLE` で制御する。

**readOnly:** 検索や診断の readOnly 利用に保守 lock・shared 登録は不要であり、外部保守を排除することも前提としない。並行変更中に読み取りが失敗することは許容し、DB の安全性は LanceDB の性質を信頼する。readOnly worker は DB を作成・修復せず、未存在・通常ディレクトリでない index は開かない。停止や cleanup の失敗は報告するが、readOnly child の停止未確認を理由に writer と同じ保護を維持したり、maintenance を阻止したりしない。停止未確認から子の生存を推測せず、自動 SIGKILL しない。

標準配置の `.search-docs-maintenance` は例外の初期化・破壊的保守同士を調停する。通常 worker の接続・write / claim は shared 登録や外部 gate を使わない。cache が空なら排他下で再確認し、marker 下で初期化する。既存 cache は初期化を抑止した worker で DB 構造を非変更確認し、その worker を通常 write に再利用する。`readOnly` は全 mutation API の認可境界ではない。identity のない既存 DB、必須 table / schema を確認できない DB は通常 writer に渡さない。[確定基準](https://github.com/otolab/search-docs/issues/198#issuecomment-7365451599) を参照。

| 状態 | 取得・作成する処理 | 保護するもの | 残った場合 |
|------|--------------------|--------------|------------|
| `gate` | 例外保守 metadata の短時間取得 | 例外同士の操作を調停する | 自動解除しない |
| `users/<UUID>` | 旧版や旧 API の登録 | 通常接続には不要 | 新しい `exclusive` は busy 判定に使わず、自動削除しない。旧版との相互排除は保証しない |
| `exclusive` | 新規 DB の初期化、purge、recreate、force-repair などで取得 | 例外の処理同士を排他する。通常 write は存在を入口で確認して拒否する（原子的な fencing ではない） | 自動解除せず、有限時間待機の後も残れば手動復旧を要する |
| `incomplete` | 初期化・変更より前に fsync して作成 | 中断状態の DB を通常 writer・初期化へ渡さない | write を拒否する `UNSTABLE` ラッチ。状態確認なしに削除しない |

新規 bootstrap は `users` に依存せず `exclusive` を取得する。通常接続は初期化途中の非空 index を診断する前にも、観測した先行例外処理の完了を最大30秒待ち、排他解除後に DB を非変更で診断する。この待機は marker の読み取りであり shared lock や gate を取得しない。待機が切れた場合や `incomplete` が残る場合は、自動回収しない。確認と後続診断は原子的ではなく、確認直後に別の処理が始まる競合を fence しない。readOnly 診断はこの待機を行わない。

管理領域と `gate` / `exclusive` / `incomplete` の作成・解除では、該当する親ディレクトリを fsync する。bootstrap は書込み可能 worker で初期化後に schema / identity を非変更検査し、worker の停止確認後に marker を削除する。その後、無登録で現在の endpoint と DB を再照合する。recreate は section の読み戻しと元文書の再確認に加え、書込み可能 worker で schema / identity を非変更検査し、停止確認してから完了する。これらは別の read-only worker による再 open ではない。CLI / MCP の purge は index 内容を削除後、空 DB を再初期化する際の schema / identity 検査を実行して worker を停止する。recreate と同じ section / source 再確認は行わない。汎用再構築 transaction の callback は必要な検査と worker 停止を完了してから戻る責任を持つ。完了前の検査失敗では marker を保持し、変更可能な worker の停止未確認では排他も保持する。readOnly 診断 child の停止未確認だけを理由には排他を保持しない。初期化後の endpoint 再照合失敗では接続を拒否するが、完了済み DB に marker を再作成しない。同期結果が不明なら marker または lock を残す側に倒す。

OpenAI 互換の初期化後の identity は現在の URL・モデル設定に由来し、URL 背後のモデル実体の不変性や endpoint の可用性を保証しない。準備済み snapshot を再利用し、実際の write / 検索時に endpoint が失敗すればその処理の失敗として扱う。builtin / Ollama では最終 identity 照合に必要な通信を行う。

通常 DB write / claim と watcher の文書保存入口は `exclusive` / `incomplete` を読み取り、拒否された writer は監視・索引処理を止める。確認は非原子的で、文書と index 間の整合や未作成 request の再送を保証しない。処理中の IndexRequest は `failed` にせず `processing` のまま残し、安定後に再選出された writer が `pending` に戻して再処理する。周期 optimize / pruning は通常 write の一部で、独立した `UNSTABLE` 遷移は行わない。

`bootstrap` や永続 `write-admission` lock のような別状態は作らない。`exclusive` と `incomplete` が担う排他・停止後の安全ラッチと重なり、強制終了時に追加の残存物と復旧手順を増やすためである。旧版の `admission` ディレクトリは現行版では参照しない。

SIGKILL、電源断、kernel crash で残った lock / marker は自動回収しない。手動復旧時は管理領域、変更可能なプロセスと保存先を確認する。現行の破壊的 CLI コマンドには別途、全アクセス停止などを利用者に確認させる条件があり、readOnly の協調モデル自体がそれを必須とするわけではない。詳細は利用者向けガイドを参照する。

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
