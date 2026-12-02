# 複数サーバの協調と保守の状態

この文書は、同じ保存先を複数の search-docs サーバが使うときの**考え方**、**`UNSTABLE` 状態**、**機能ごとの扱い**を1か所にまとめたものです。各状態の詳細と状態遷移は [state-model.md](./state-model.md)、利用者向けの復旧手順は [user-guide.md](./user-guide.md) を参照してください。

> この文書は #198（PR #200）の時点の実装に合わせて書いています。「考え方」の節は設計の意図、「機能一覧」の節は現在の実装です。両者がずれている箇所は最後の節にまとめています。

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

- LanceDB が持つ性質（commit の原子性、同時書き込みの扱いなど）は全面的に信頼し、検証しません。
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
| 保守中 | `exclusive` がある | 新しい利用者は登録できない（有限時間待つ） | 例外の処理の owner 以外は拒否する |
| `UNSTABLE` | `incomplete` がある | できない。明示的な復旧が必要 | 例外の処理の owner 以外は拒否する |
| `UNKNOWN` | 中身があるのに `embedding_identity` が無い DB、必須 table / schema を確認できない DB | 通常 writer を開始しない。明示的な復旧を案内する | ― |

`UNKNOWN` は保存先の印ではなく、起動時の診断の結果です。

### 2.3 例外の処理の手順

```
exclusive を取る（shared 登録が1つでもあれば busy）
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

- 通常の write は、LanceDB を呼ぶ前に、保存先が「通常」かどうかを確認します。`exclusive` か `incomplete` があれば、書き込みを失敗させます（`WriteAdmissionClosedError`）。例外の処理の owner（同じプロセスの中で `markIncomplete()` したもの）だけが通ります。
- 書き込みを拒否された writer は、次のように動きます。
  1. 監視と索引の作成を止め、sleeping に戻る
  2. 処理中だった作業（索引の作成など）は失敗として破棄する。IndexRequest は `failed` にせず `processing` のまま残す
  3. heartbeat の writer claim を手放す
  4. `UNSTABLE` の間は選挙に参加しない
  5. 通常に戻ったら選挙に再参加する。選ばれた writer が `processing` を `pending` に戻し、queue から改めて処理する
- 同じプロセスが writer を取り戻すことは前提にしません。中断した作業の続行や再送もしません。

### 2.5 対象にしないもの

- 周期 optimize / pruning：単一の writer が行う通常の write なので、`UNSTABLE` に遷移しません。
- 複数の table、複数の commit にまたがる途中状態の扱い、再処理の冪等性：#199 で扱います。

### 2.6 復旧

製品には、自動の復旧機能も offline の復旧機能も作りません。`gate` / `exclusive` / `incomplete` / shared 登録が残ったときは、人が対象の保存先と、全プロセスと子プロセスの停止を確認してから、DB cache を手で削除し、`search-docs server start` などで作り直します。手順は [user-guide.md](./user-guide.md) を参照してください。

## 3. 保守ロックの構成

`.search-docs-maintenance/` は、index と documents の親ディレクトリに置きます（標準の兄弟配置の場合だけ。Windows と非標準の配置は調停の対象外です）。

| パス | 役割 | 取る処理 |
|---|---|---|
| `gate` | 下の3つを変更する間だけ取る短い排他 | 登録、解除、`exclusive` の取得 |
| `users/<UUID>` | shared 登録。「書き込み可能な worker で DB を使っている」ことを表す。`identity`（プロジェクトと保存先と files 設定）を持つ | 書き込み可能な DB 接続をするサーバ、一部の保守コマンド |
| `exclusive` | 例外の処理の排他。shared 登録が1つでもあると取れない | bootstrap、purge、recreate、force-repair |
| `incomplete` | `UNSTABLE` マーカー | `exclusive` を持つ例外の処理 |

- 異なる `identity` の shared 登録は同時に存在できません（同じ保存先を別の設定で使うことを防ぎます）。
- 読むだけの利用（検索、診断）には、shared 登録は要りません。読み取り中に並行の変更で失敗することは許容します。

## 4. 機能一覧

### 4.1 サーバ

| 機能 | 入口 | 保守ロック | 書き込み | 状態 |
|---|---|---|---|---|
| MCP サーバの起動 | `packages/mcp-server/src/state.ts` `createService` | 起動時の診断（DB は見ない）→ shared 登録 → DB 接続。空の DB なら shared の前に `exclusive` を取り bootstrap | writer に昇格した場合だけ | 通常のみ。`incomplete` があれば起動を拒否する |
| HTTP サーバの起動 | `search-docs server start`（`packages/server/src/bin/server.ts`） | MCP と同じ | 同上 | 同上 |
| bootstrap（空の DB の初期化） | `DBEngine.connect()` / `initModel()` | `exclusive` → `incomplete` → 初期化 → 検証 → 解除 → shared 登録 → 再診断 | 例外の処理 | `UNSTABLE` を経由する |
| writer の選挙と昇格 | `WatcherProcess` | shared 登録の下 | 通常の write | `UNSTABLE` のときは参加しない |
| 検索、文書・アウトラインの取得、状態の確認 | MCP `search` / `get_document` / `get_outline` / `index_status` / `get_system_status`、CLI `search` / `index status` / `server status` | 不要 | なし | 通常 |
| 重複の診断 | MCP `diagnose_duplicates` | 不要（別プロセスで読む） | なし | 通常 |

### 4.2 index と保守

| 機能 | 入口 | 保守ロック | 書き込み | 状態 |
|---|---|---|---|---|
| 索引の再作成要求 | CLI `index rebuild`（サーバに要求） | サーバの shared 登録の下 | 通常の write（writer が queue から処理） | 通常 |
| index の削除 | CLI `index purge --confirm-isolated`、MCP `index_purge` | `exclusive` → `incomplete` → 削除 → 空の DB を初期化して検証 → 解除。MCP は自分のサービスを止めて shared 登録を外してから取る | 例外の処理 | `UNSTABLE` を経由する |
| index の作り直し | CLI `index recreate --confirm-isolated` | `exclusive` → `incomplete` → 削除 → 文書から作り直して検証 → 解除 | 例外の処理 | `UNSTABLE` を経由する |
| table の作り直し | CLI `maintenance force-repair --table <name> --confirm <値> --backup --isolated` | `exclusive`（`incomplete` が残っていれば拒否）→ 読み取り専用で診断 → `incomplete` → table を drop して作り直す → 解除 | 例外の処理 | `UNSTABLE` を経由する |
| table の診断 | CLI `maintenance repair`、MCP `maintenance_repair` | shared 登録（4章のずれを参照） | なし（`repair_tables` は読み取りだけ） | 通常 |

### 4.3 その他

| 機能 | 入口 | 備考 |
|---|---|---|
| 設定ファイルの作成 | CLI `config init`、MCP `init` | DB には触れない |
| 関連プロジェクト | MCP `list_related_projects` / `add_related_project` | 設定の変更だけ |
| Embedding サーバ | CLI `embedding start` / `stop` / `status` / `download` | 保存先の調停とは独立。複数のサーバから共有して使える |
| HTTP サーバの停止・再起動 | CLI `server stop` / `restart` | 停止を確認できないときは自動で SIGKILL しない |

## 5. 考え方と実装のずれ、未決の点

レビューで確認したい点です。

1. **`maintenance repair` にやることが無い**
   - 経緯：PR #169（Issue #160）で、通常の repair は「読めない table を削除しない」ことになりました。table の作り直しは force-repair に移っています。そのため、`repair_tables` は table が読めるかを確かめるだけになっています。
   - それにもかかわらず、CLI と MCP の repair は shared 登録を取り、書き込み可能な DBEngine を使っています。CLI では DBEngine にロックを渡していないので、DBEngine が自分でもう1つ shared 登録を作ります（`identity` なし）。repair の実行中に別のサーバが起動すると、`identity` を読めずに起動を拒否されます。
   - 読むだけなら、shared 登録の無い読み取り専用の接続で足ります。
   - 名前、出力（今は通らない「修復しました」の分岐が残っている）、「repair でできることを探す」ことは別の作業として扱います。
2. **「起動直後は読むだけ」と実装の違い**
   - 考え方では、起動したサーバは昇格するまで読むだけです。
   - 実装では、サーバは起動時から書き込み可能な DB 接続を開き、shared 登録を持ちます（実際の書き込みは昇格後だけ）。そのため、サーバが1つでも動いている間は、`exclusive` を使う例外の処理はすべて busy になります。
   - その結果、`UNSTABLE` による書き込みの拒否は、保守ロックに参加しないプロセス（非標準の配置、Windows、旧版）に対する防御として働きます。
3. **既存の DB での scalar index の作成**：例外の処理として扱うか、通常の write（writer の選出後に再試行）として扱うかが決まっていません。
4. **起動時の read-only preflight**：#198 では「read-only の事前診断 → shared 登録 → 再診断」の順にするとしています。実装の事前診断は `skipDatabase: true` で、DB を見ていません。
