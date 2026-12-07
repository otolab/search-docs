# 複数サーバの協調と保守の状態

この文書は、同じ保存先を複数の search-docs サーバが使うときの**考え方**、**`UNSTABLE` 状態**、**機能ごとの扱い**を1か所にまとめたものです。各状態の詳細と状態遷移は [state-model.md](./state-model.md)、利用者向けの復旧手順は [user-guide.md](./user-guide.md) を参照してください。

> この文書は #198（PR #200）の設計と実装をまとめます。通常操作と例外保守の責任分界は [確定基準](https://github.com/otolab/search-docs/issues/198#issuecomment-7365451599)、文書保存入口の扱いは [判断記録](https://github.com/otolab/search-docs/issues/198#issuecomment-7366141721) を参照してください。

## 1. 複数起動の考え方

### 1.1 前提：サーバは何個でも起動される

search-docs のサーバ（MCP サーバ、`search-docs server start` の HTTP サーバ）は、利用者が意識しないまま同じプロジェクトで何個も起動されます。例えば、Claude Code のセッションごとに MCP サーバが1つずつ起動します。中央の管理プロセスは置きません。

### 1.2 疎結合：他のサーバの面倒は見ない

- 各サーバは、自分の整合性と、自分の失敗からの復帰にだけ責任を持ちます。
- 他のサーバを kill したり、fence（古い接続の書き込みを無効化）したり、他のサーバが残したものを後始末したりしません。後から起動したサーバは、先に起動したサーバの責任を負いません。
- サーバ同士は直接通信しません。協調に使うのは、共有ストレージ上の次の2つだけです。
  - **heartbeat**：LanceDB の中にあり、通常の書き込み担当（writer）を1つ選ぶのに使います。
  - **保守ロック**：`.search-docs-maintenance/` の下のディレクトリで、例外の処理を調停するのに使います（2章）。

### 1.3 起動直後は読むだけ

起動したサーバは、まず**読む側**として動きます。検索、文書の取得、状態の確認には writer である必要がありません。起動したサーバは全員が検索に応えます。

### 1.4 書くのは昇格した1プロセスだけ（singleton writer）

ファイルの監視と DB への書き込みは、heartbeat の選挙で選ばれた1プロセスだけが行います。

1. 各サーバは DB に接続した後、heartbeat を読みます（sleeping 状態）。
2. writer がいないか、heartbeat が期限切れ（120秒）なら、ランダムに待ってから（最大5秒）claim を書き込み、4秒後に読み戻します。
3. 読み戻した値が自分なら writer に昇格します（watching 状態）。昇格時に次のことを行います。
   - 設定と DB を再診断する
   - 前の writer が `processing` のまま残した IndexRequest を `pending` に戻す
   - FileWatcher、起動時の照合（StartupSyncWorker）、IndexWorker を開始する
4. writer は20秒ごとに heartbeat を更新します。sleeping のサーバは45秒ごとに heartbeat を確認し、期限切れなら選挙に参加します。
5. 正常に停止する writer は、処理中の作業を待ってから claim を手放します。異常終了した場合は、heartbeat が期限切れになると別のサーバが引き継ぎます。

この仕組みで保護されている書き込みを、この文書では**通常の write** と呼びます。文書の保存と削除、索引の作成、周期 optimize / pruning、索引の再作成要求（`index rebuild`）がこれに当たります。

通常の write については、次の割り切りをしています。

- DB の通常 write や claim の安全性は LanceDB の commit に委ね、外部 shared lock や gate で直列化しません。選挙は重複作業の抑制であり fencing ではありません。
- この前提は LanceDB 外の FileStorage に拡張しません。文書保存前にも marker を読む入口確認を行いますが、確認後に marker が現れる競合や文書・索引間の原子的整合は保証しません。
- writer が一時的に重なった場合（旧 writer が fence されないため）に起きる問題は、処理ごとの冪等性の問題として別に扱います（#199）。

### 1.5 例外の処理

通常の write の外側に、**例外の処理**があります。DB の構造を作ったり壊したりする処理で、これを singleton writer の仕組みでは守れません。

- 空の DB の初期化（bootstrap）
- 構造変更、index の削除と再作成（purge / recreate）、復元
- 読めない table の作り直し（force-repair）

例外の処理は、保守ロックの `exclusive` を取り、`UNSTABLE` マーカーを置いてから行います（2章）。

## 2. `UNSTABLE` 状態

### 2.1 目的

`UNSTABLE` は「例外の処理が進行中、または途中で止まった」ことを表す、保存先全体の状態です。例外の処理の途中にある DB を、通常の利用（特に通常の write）に渡さないために使います。

実体は、保守ロックの下にある `incomplete` ディレクトリです（`.search-docs-maintenance/incomplete`）。中身は空で、owner や処理の段階は記録しません。

### 2.2 保存先の状態

| 状態 | 判定 | 通常の利用 | 書き込み |
|---|---|---|---|
| 通常 | `exclusive` も `incomplete` も無い | できる | singleton writer だけができる |
| 保守中 | `exclusive` がある | 読取りは試行可能。並行変更で失敗し得る | 通常の write / claim は拒否する |
| `UNSTABLE` | `incomplete` がある | 診断などの読取りは試行可能。writer は止め、明示的な復旧が必要 | 通常の write / claim は拒否する |
| `UNKNOWN` | 中身があるのに `embedding_identity` が無い DB、必須 table / schema を確認できない DB | 通常 writer を開始しない。明示的な復旧を案内する | ― |

`UNKNOWN` は保存先の印ではなく、起動時の診断の結果です。

### 2.3 例外の処理の手順

```
exclusive を取る（他の例外処理と排他。旧 users は busy 判定しない）
  → もう一度診断する（取る前と状態が変わっていないか）
  → incomplete を作り、ディレクトリと親を fsync する      ← ここから UNSTABLE
  → DB を変更する
  → 変更結果を検証する
  → 変更に使った worker の停止を確認する
  → incomplete を消し、親を fsync する                   ← ここで UNSTABLE が終わる
  → exclusive を外す
```

- マーカーは、fsync が終わってから DB の変更を始めます。
- 途中で失敗したときや停止したときは、マーカーを残します。電源断の後などで状態が曖昧なときも、マーカーが残る側に倒します。誤って異常と判定されても手動の復旧で済みますが、誤って正常と判定されることは許容しません。
- 変更に使った worker の停止を確認できないときは、`exclusive` も保持します。
- マーカーと lock は自動では回収しません。

### 2.4 `UNSTABLE` のときの通常の write

- 通常の DB write / claim と watcher の文書保存入口は、保存先が「通常」かどうかを読み取ります。`exclusive` か `incomplete` があれば拒否します（`WriteAdmissionClosedError`）。例外の処理の owner は自分の marker 下で DB を変更できます。確認と書込みは原子的ではありません。
- 書き込みを拒否された writer は、次のように動きます。
  1. 監視と索引の作成を止め、sleeping に戻る
  2. 処理中だった作業（索引の作成など）は失敗として破棄する。IndexRequest は `failed` にせず `processing` のまま残す
  3. `UNSTABLE` の間は選挙に参加しない。heartbeat 行が直ちに削除されるとは限らない
  4. 通常に戻ったら自己 claim の放棄を試み、選挙に再参加する。選ばれた writer が `processing` を `pending` に戻し、既存 queue から改めて処理する
- 同じプロセスが writer を取り戻すことは前提にしません。未作成 request の再送や FileStorage と index の原子的な整合は保証しません。recreate と通常保存の同時実行を避けるため、破壊操作の人による全停止確認は引き続き必要です。

### 2.5 対象にしないもの

- 周期 optimize / pruning：単一の writer が行う通常の write なので、`UNSTABLE` に遷移しません。
- 複数の table、複数の commit にまたがる途中状態の扱い、再処理の冪等性：#199 で扱います。

### 2.6 復旧

製品には、自動の復旧機能も offline の復旧機能も作りません。`gate` / `exclusive` / `incomplete` が残ったときは、人が対象の保存先と、全プロセスと子プロセスの停止を確認してから、DB cache を手で削除し、`search-docs server start` などで作り直します。手順は [user-guide.md](./user-guide.md) を参照してください。

## 3. 保守ロックの構成

標準の兄弟配置では `.search-docs-maintenance/` を index と documents の親に置きます。非標準 DB の既定管理パスは DB ごとの sibling です。破壊的 CLI 操作の配置制限と Windows 制限は別途 [user-guide.md](./user-guide.md) を参照してください。

| パス | 役割 | 取る処理 |
|---|---|---|
| `gate` | 保守 metadata の操作を調停する短い排他 | 例外の `exclusive` の取得 |
| `users/<UUID>` | 旧版や旧 API の shared 登録 | 通常サーバは作らず、例外排他の busy 判定にも使わない |
| `exclusive` | 例外の処理同士の排他 | bootstrap、purge、recreate、force-repair |
| `incomplete` | `UNSTABLE` マーカー | `exclusive` を持つ例外の処理 |

- 旧 `users` は自動削除しません。新旧版の相互排除を保証せず、旧版・他ホストを含む全停止確認は人が行います。
- 読むだけの利用（検索、診断）には shared 登録、管理領域の作成、保守待ちは要りません。読み取り中に並行の変更で失敗することは許容します。

## 4. 機能一覧

### 4.1 サーバ

| 機能 | 入口 | 保守ロック | 書き込み | 状態 |
|---|---|---|---|---|
| MCP サーバの起動 | `packages/mcp-server/src/state.ts` `createService` | 設定の事前診断（DB は見ない）→ 無登録の DB 接続。先行例外処理の観測時は有限待機し、空 DB は例外 bootstrap | 通常 write は writer 昇格後 | 読取りは試行可能、write / claim は marker 中拒否 |
| HTTP サーバの起動 | `search-docs server start`（`packages/server/src/bin/server.ts`） | MCP と同じ | 同上 | 同上 |
| bootstrap（空の DB の初期化） | `DBEngine.connect()` / `initModel()` | `exclusive` → 再確認 → `incomplete` → 初期化・検証 → worker 停止 → complete・解除 → 無登録の再診断 | 例外の処理 | `UNSTABLE` を経由する |
| writer の選挙と昇格 | `WatcherProcess` | 通常 shared 不要 | 通常の write | `UNSTABLE` のときは参加しない |
| 検索、文書・アウトラインの取得、状態の確認 | MCP `search` / `get_document` / `get_outline` / `index_status` / `get_system_status`、CLI `search` / `index status` / `server status` | 不要 | なし | 通常 |
| 重複の診断 | MCP `diagnose_duplicates` | 不要（別プロセスで読む） | なし | 通常 |

### 4.2 index と保守

| 機能 | 入口 | 保守ロック | 書き込み | 状態 |
|---|---|---|---|---|
| 索引の再作成要求 | CLI `index rebuild`（サーバに要求） | 通常 shared 不要 | 通常の write（writer が queue から処理） | 通常 |
| index の削除 | CLI `index purge --confirm-isolated`、MCP `index_purge` | `exclusive` → `incomplete` → 削除 → 空の DB を初期化して検証・worker 停止 → 解除。MCP は自分のサービスを止めてから取る | 例外の処理 | `UNSTABLE` を経由する |
| index の作り直し | CLI `index recreate --confirm-isolated` | `exclusive` → `incomplete` → 削除 → 文書から作り直して検証 → 解除 | 例外の処理 | `UNSTABLE` を経由する |
| table の作り直し | CLI `maintenance force-repair --table <name> --confirm <値> --backup --isolated` | `exclusive`（`incomplete` が残っていれば拒否）→ 読み取り専用で診断 → `incomplete` → table を drop して作り直す → 解除 | 例外の処理 | `UNSTABLE` を経由する |
| table の診断 | CLI `maintenance repair`、MCP `maintenance_repair` | 登録なし | なし（`repair_tables` は読み取りだけ） | 並行変更による読取り失敗を許容 |

### 4.3 その他

| 機能 | 入口 | 備考 |
|---|---|---|
| 設定ファイルの作成 | CLI `config init`、MCP `init` | DB には触れない |
| 関連プロジェクト | MCP `list_related_projects` / `add_related_project` | 設定の変更だけ |
| Embedding サーバ | CLI `embedding start` / `stop` / `status` / `download` | 保存先の調停とは独立。複数のサーバから共有して使える |
| HTTP サーバの停止・再起動 | CLI `server stop` / `restart` | 停止を確認できないときは自動で SIGKILL しない |

## 5. 考え方と実装のずれ、未決の点

レビューで確認したい点です。

1. **repair**：`repair_tables` は読取り診断であり、table を再作成しません。名前や出力の改善は別作業です。force-repair の問題は #203 を参照してください。
2. **readOnly の範囲**：通常 worker の `--read-only` は起動時の作成・初期化抑止であり、全 mutation API の認可境界ではありません。既存 DB の非変更 preflight 後、同じ worker を通常 write に利用します。
3. **既存 DB の scalar index**：preflight は存在を検査・自動作成しません。既存 DB での新しい作成入口は追加していません。
4. **起動時の診断**：`skipDatabase: true` の設定事前診断は DB を見ません。DB 接続時に schema / identity の非変更 preflight を行います。部分 DB・UNKNOWN は自動補完しません。
