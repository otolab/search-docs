# ファイル監視機能

## 概要

Markdownファイルの変更を監視し、自動的にインデックスを更新する機能です。ファイルの追加・変更・削除を検出し、バックグラウンドで再インデックスを実行します。

## 採用技術

**@parcel/watcher** を使用しています。

**採用理由**:
- **大規模プロジェクト対応**: ネイティブC++実装により、10万ファイル規模でも効率的
- **Node.jsへの負荷が低い**: イベントスロットリングをネイティブスレッドで実行
- **簡単セットアップ**: プリビルドバイナリで追加の依存なし
- **実績**: Parcel, Nuxt.js, Viteで採用済み

他の選択肢（chokidar、Watchman直接利用）と比較した詳細は [ADR-017](./architecture-decisions.md#adr-017-parcelwatcherによるファイル監視) を参照。

## 実装

### アーキテクチャ（3層構造）

Issue #99で導入されたツリーウォークベースの3層フィルタリング構造：

```
Layer 0: ツリーウォーク（buildWatchTargets）
  パターン解析 + ディレクトリ走査
    ↓
  deep/shallow subscription を決定
    ↓
Layer 1: @parcel/watcher subscription
  deep root: 再帰監視（COMMON_IGNORES + exclude のみ）
  shallow root: 直下ファイルのみ（全サブディレクトリを ignore）
    ↓
Layer 2: イベント種別ごとの処理
  Markdownファイル → sources / .gitignore を確認
  deep root内の新規ディレクトリ → 配下を部分走査
    ↓
  FileChangeEvent発火
    ↓
  WatcherProcess
    ├─ add/change → FileStorage保存 + IndexRequest作成
    └─ unlink → section削除 + FileStorage削除
  IndexWorker → Markdown分割・埋め込み → LanceDB
```

### 実装ファイル

**場所**: `packages/server/src/discovery/file-watcher.ts`

**主要クラス**: `FileWatcher`

```typescript
export class FileWatcher extends EventEmitter {
  private subscriptions: watcher.AsyncSubscription[] = [];
  private subscribedTargets: WatchTarget[] = [];
  private directoryScans = new Map<string, Promise<void>>();

  async start(): Promise<void> {
    await this.discovery.loadGitignore();
    const targets = await buildWatchTargets(this.rootDir, this.filesConfig);
    const callback = (err, events) => {
      const createdDirectories = new Set<string>();
      for (const event of events) {
        const eventType = this.convertEventType(event.type);
        if (eventType === 'add' && this.isNewDeepDirectory(event.path)) {
          createdDirectories.add(path.resolve(this.rootDir, event.path));
          continue;
        }
        if (this.shouldProcessFile(event.path, eventType)) {
          this.handleFileEvent(eventType, event.path);
        }
      }
      for (const directory of createdDirectories) {
        this.scanNewDirectory(directory);
      }
    };

    for (const target of targets) {
      this.subscriptions.push(await watcher.subscribe(
        target.root,
        callback,
        { ignore: [...target.ignorePatterns, ...target.ignorePaths] },
      ));
      this.subscribedTargets.push(target);
    }
  }

  async stop(): Promise<void> {
    for (const subscription of this.subscriptions) {
      await subscription.unsubscribe();
    }
  }
}
```

### 主な機能

1. **ファイル変更の検出**
   - 追加（`add`）: 新規Markdownファイルの作成
   - 変更（`change`）: 既存ファイルの更新
   - 削除（`unlink`）: ファイルの削除

2. **3層フィルタリング**
   - **Layer 0**: ツリーウォーク（`buildWatchTargets`）
     - `sources`パターンを解析し、shallow/deepを判定
     - glob中間パターンを実ディレクトリに展開
     - subscription単位（deep root, shallow root）を決定
   - **Layer 1**: @parcel/watcher subscription
     - deep root: 再帰監視（COMMON_IGNORES + exclude のみ）
     - shallow root: 直下ファイルのみ（全サブディレクトリをignore）
   - **Layer 2**: 精密フィルタ（`shouldProcessFile`）
     - `sources`パターンの minimatch + .md 拡張子チェック

3. **共通除外パターン（COMMON_IGNORES）**
   ```typescript
   export const COMMON_IGNORES = [
     '**/node_modules/**',
     '**/.git/**',
     '**/.venv/**',
     '**/dist/**',
     '**/build/**',
     '**/.search-docs/**',
   ];
   ```

4. **shallow/deep 監視の自動判定**
   - パターンに `**` が含まれる → deep（再帰監視）
   - `**` がない → shallow（直下のみ）

   | パターン | 判定 | 意味 |
   |---------|------|------|
   | `docs/**` | deep | docs/ 以下を再帰的に監視 |
   | `docs/**/*.md` | deep | 同上 |
   | `*.md` | shallow | ルート直下のみ |
   | `docs/*` | shallow | docs/ 直下のみ |
   | `README.md` | shallow | ルート直下の特定ファイル |

5. **glob プレフィックス解決**
   `systems/*/docs/**` のように中間にglobを含むパターンは、ディレクトリ走査で実パスに展開：
   ```
   systems/ → app-a/docs/ → deep
           → app-b/docs/ → deep
   ```

6. **デバウンス機能**
   - デフォルト300ms
   - 短時間の連続変更をまとめて1回の処理に

### 設定

**WatcherConfig**（`packages/types/src/config.ts`）:

```typescript
export interface WatcherConfig {
  enabled: boolean;        // ファイル監視を有効にするか
  debounceMs: number;      // デバウンス時間（ミリ秒）
  awaitWriteFinishMs: number;  // （@parcel/watcherでは未使用）
}
```

**デフォルト値**:

```typescript
watcher: {
  enabled: true,
  debounceMs: 300,
  awaitWriteFinishMs: 200,  // 互換性のため残存、実際は使用されない
}
```

## 処理フロー

### 起動時（Layer 0: ツリーウォーク）

```
FileWatcher.start()
  ↓
buildWatchTargets(projectRoot, sources, exclude)
  ↓
パターン解析（analyzePattern）
  - `**` 有無で shallow/deep 判定
  - glob プレフィックスを実ディレクトリに展開
  ↓
WatchTarget[] を生成
  - deep: { type: 'deep', root: 'docs/' }
  - shallow: { type: 'shallow', root: './', ignore: ['docs/', 'prompts/'] }
  ↓
各 WatchTarget に対して subscription 作成
```

### ファイル追加/変更時（Layer 1 → Layer 2）

```
ファイル保存
  ↓
@parcel/watcher (ネイティブC++)がイベント検出
  ↓
Layer 1: subscription のignoreパターンでフィルタリング
  - deep: COMMON_IGNORES + exclude のみ
  - shallow: COMMON_IGNORES + exclude + 全サブディレクトリ
  ↓
Layer 2: Markdownファイルの sources / .gitignore 判定
  ↓
デバウンス（300ms）
  ↓
'change'イベント発火
  ↓
WatcherProcess が FileStorage に保存し IndexRequest を作成
  ↓
IndexWorker がバックグラウンドで分割・埋め込みを行い LanceDB を更新
```

### deep target 内に新しいディレクトリができた場合

Linux ARM64 の調査では、親ディレクトリの通知が届く一方で子 Markdown の通知が欠ける試行を観測しました。新しいディレクトリへの watch 登録との競合は `@parcel/watcher` v2.5.6 の処理順序と整合する有力な説明ですが、今回 watch 登録時刻は計測しておらず、因果関係は確定していません。deep target に対するディレクトリ作成通知を受け取ったときは、作成されたディレクトリ配下を一度だけ部分走査し、見つかった Markdown を通常の `add` イベント経路へ渡します。

部分走査も既存の `FileDiscovery` 判定を通るため、`sources`、`exclude`、設定で有効な `.gitignore` が適用されます。以降は通常のデバウンス、`WatcherProcess` による FileStorage 保存と IndexRequest 作成、IndexWorker による LanceDB 索引化を行います。

適用範囲は、deep target 内でディレクトリ作成通知自体を受け取れた場合です。浅い監視対象はサブディレクトリを監視範囲に含めません。また、ディレクトリ通知そのものが失われた場合や、通常の起動時走査が完了した後に通知のない場所へファイルが作られた場合を定期的に再走査する仕組みではありません。

### ファイル削除時

```
ファイル削除
  ↓
@parcel/watcherがunlinkイベント検出
  ↓
Layer 1 → Layer 2 フィルタリング（同上）
  ↓
デバウンス（300ms）
  ↓
'change'イベント発火（type: 'unlink'）
  ↓
WatcherProcess が LanceDB の section と FileStorage の文書を削除
```

## パフォーマンス特性

### @parcel/watcherの利点

1. **ネイティブC++実装**
   - イベントスロットリングをネイティブスレッドで実行
   - Node.jsメインプロセスを圧迫しない

2. **大規模プロジェクトに強い**
   - 10万ファイル規模でも効率的
   - 大量ファイル変更（npm install, git checkout）に耐性あり

3. **Watchman連携（オプション）**
   - システムにWatchmanがあれば自動的に利用
   - 常駐デーモンがファイルシステム変更をメモリ保持
   - **必須ではない**: Watchmanなしでも十分に動作

4. **プリビルドバイナリ**
   - 13種類のプラットフォーム対応
   - 通常のnpm installでビルド不要
   - Python等の依存なし

### デバウンスの効果

短時間の連続変更をまとめて1回の処理にする：

```
保存 → 300ms以内 → 保存 → 300ms以内 → 保存 → 300ms後に1回処理
```

## テスト

**テストファイル**:
- `packages/server/src/discovery/__tests__/file-watcher.test.ts`
- `packages/server/src/discovery/__tests__/new-directory-recovery.test.ts`
- `packages/server/src/discovery/__tests__/watch-targets.test.ts`

新規ディレクトリ回復テストでは、Parcel watcher からディレクトリ作成通知だけを注入し、既に存在する子 Markdown の通知を意図的に省きます。FileWatcher が対象ファイルを `add` として回収すること、さらに実サービス経路で FileStorage 保存と LanceDB section 作成まで進むことを確認します。`sources`、`exclude`、`.gitignore` の除外も確認します。このテストは `pnpm --filter @search-docs/server test:unit` で実行されます。

**テストケース（watch-targets.test.ts）**:
- ✅ パターン解析（analyzePattern）: deep/shallow判定、globプレフィックス抽出、特殊ケースを網羅
- ✅ WatchTargets構築（buildWatchTargets）: deep/shallow分離、glob展開、複合パターン、除外処理、重複排除を網羅

## 後方互換

Issue #99で `files.include` → `files.sources` にリネームされましたが、後方互換性を維持：

- `files.include` は `files.sources` にマッピングされて動作
- バリデーターは両方を受け付ける
- 既存プロジェクトはそのまま動作

## 今後の検討事項

1. **Watchmanの推奨**
   - ドキュメントにWatchmanインストールのメリットを記載
   - ただし必須とはしない

2. **パフォーマンスモニタリング**
   - 大規模プロジェクトでの実際のメモリ使用量・CPU使用率の測定
   - 必要に応じてログ追加

## 関連ドキュメント

- **アーキテクチャ決定記録**:
  - [ADR-017](./architecture-decisions.md#adr-017-parcelwatcherによるファイル監視) - 技術選定の詳細
  - [ADR-019](./architecture-decisions.md#adr-019-files-sources-リネームとツリーウォーク監視) - sources リネーム + ツリーウォーク
- **実装ファイル**:
  - `packages/server/src/discovery/file-watcher.ts`
  - `packages/server/src/discovery/watch-targets.ts`
- **テストファイル**:
  - `packages/server/src/discovery/__tests__/file-watcher.test.ts`
  - `packages/server/src/discovery/__tests__/watch-targets.test.ts`
- **関連Issue/PR**:
  - Issue #99: files.include → files.sources リネーム + shallow/deep ツリーウォーク監視
  - PR #100: 実装完了
