# 🐕️ search-docs ドキュメント

このディレクトリには、search-docsプロジェクトの技術ドキュメントが含まれています。

## ドキュメント構成

### プロジェクトルート
- **README.md**: プロジェクト概要
- **AGENTS.md**: AI エージェント向けの開発ガイドライン
- **CLAUDE.md**: Claude Code 固有の設定

### docs/ ディレクトリ
技術仕様、設計文書、調査レポート

### 調査レポート配置方針
深い技術調査や設計決定の記録は以下のルールで配置します：

1. **一時的な調査レポート**
   - 配置: `<project-root>/research-report.<topic>.v<N>.md`
   - 理由: 作業中のレポートはルートで管理し、可視性を高める
   - 例: `research-report.section-type-structure.v1.md`

2. **確定した設計文書**
   - 配置: `docs/`
   - 理由: プロジェクトの正式な技術文書として保管
   - 該当する場合は `architecture-decisions.md` に ADR として統合

3. **ライフサイクル**
   - 調査完了後、重要な結論は `docs/` の該当文書に反映
   - 一時レポートは適切なタイミングで削除または `docs/archived/` に移動

## ドキュメント一覧

### コアドキュメント

#### [architecture.md](./architecture.md)
システムアーキテクチャの詳細な説明

- システム構成
- コアコンポーネント
- Vector検索エンジン
- 文書処理層
- データストレージ
- 通信プロトコル
- パフォーマンス最適化

#### [architecture-decisions.md](./architecture-decisions.md)
アーキテクチャ決定記録 (ADR)

- ADR-001: TypeScript + Python ハイブリッド構成
- ADR-002: LanceDB の採用
- ADR-003: JSON-RPC 通信プロトコル
- 将来の重要な設計決定

#### [data-model.md](./data-model.md)
データモデル設計

- Document と Section の構造
- ストレージレイヤーと検索レイヤーの分離
- フラット構造の採用理由 (PyArrow パフォーマンス最適化)
- Dirty 管理と状態遷移

#### [client-server-architecture.md](./client-server-architecture.md)
クライアント・サーバーアーキテクチャ

#### [multi-server-coordination.md](./multi-server-coordination.md)
複数サーバの協調と保守の状態

- 複数起動の考え方（疎結合、singleton writer への昇格）
- `UNSTABLE` 状態と例外の処理の手順
- 機能ごとの保守ロックと書き込みの扱い

#### [client-library.md](./client-library.md)
クライアントライブラリ仕様

- インストールと基本的な使用方法
- 全APIメソッドの詳細（search, getDocument, indexDocument, rebuildIndex, getStatus, healthCheck）
- エラーハンドリング
- タイムアウト制御
- 完全な使用例
- トラブルシューティング

#### [type-definitions.md](./type-definitions.md)
型定義の詳細

#### [implementation-details.md](./implementation-details.md)
実装の詳細

#### [markdown-splitter-design.md](./markdown-splitter-design.md)
Markdown 分割アルゴリズムの設計

#### [file-watcher-design.md](./file-watcher-design.md)
ファイル監視機能の設計

#### [hierarchical-content-issue.md](./hierarchical-content-issue.md)
階層的コンテンツ処理の課題

### 調査レポート（現在進行中）

#### [../prompts/tasks/research-report.section-type-structure.v1.md](../prompts/tasks/research-report.section-type-structure.v1.md)
Section型構造の調査レポート (2025-01-27)

- TypeScript vs Python 型構造の不一致の発見
- sebas-chan プロジェクトの調査
- フラット構造採用の決定理由
- 実装変更の完全な記録
- **配置**: prompts/tasks（調査完了）

### ユーザー向けドキュメント

#### [user-guide.md](./user-guide.md)
包括的な使用方法ガイド

- 初回セットアップ手順
- 基本的な使い方（サーバ起動、検索、インデックス管理）
- 設定ファイルの詳細説明
- CLIコマンドの概要
- Claude Code統合
- トラブルシューティング
- FAQ

#### [quick-start.md](./quick-start.md)
5分で試すクイックスタートガイド

- ステップバイステップのチュートリアル
- サンプルプロジェクトの作成
- 実際の検索体験
- クリーンアップ手順

#### [cli-reference.md](./cli-reference.md)
CLIコマンドの完全なリファレンス

- グローバルオプション
- serverコマンド（start, stop, status, restart）
- searchコマンド
- indexコマンド（rebuild, status）
- configコマンド
- 終了コード

#### [mcp-integration.md](./mcp-integration.md)
Claude Code統合ガイド（MCP Server）

- MCPの概要
- セットアップ方法（プロジェクトスコープ、グローバル、CLI）
- 利用可能なツール（search, get_document, index_status）
- 使用例
- トラブルシューティング
- パフォーマンス最適化

#### [cloud-agent-deployment.md](./cloud-agent-deployment.md)
Cursor Cloud Agent VM 向け運用

- Build `install` と索引スナップショットの分離
- `.cursor/environment.json` / `scripts/cloud-agent/`
- 外部ドキュメント・索引パス、`.gitignore`、HF prefetch

#### [docker-deployment.md](./docker-deployment.md)
Docker構成ガイド

- 1イメージ・2モードのコンセプト
- 利用形態（単体 / 共有Embeddingサーバ）
- Embeddingサーバ自動検出
- Dockerイメージ構成（マルチステージビルド）
- 既知の問題と修正内容（7件のバグ修正）
- MLX / GPU の制約
- 技術的な詳細

### 開発者向けドキュメント

#### [testing.md](./testing.md)
ローカルon-demandテスト基盤と Issue #164 の限定観測記録

- CI workflowのcommand群とローカルimageの検証結果を区別
- CPU-onlyの通常CLI cycle、model artifact、観測限界
- suite imageのsource欠落と再現性上の未完了項目

#### [release-process.md](./release-process.md)
リリースプロセスの完全ガイド

- GitHub Actions自動化フロー
- Changesetの使用方法
- リリースブランチの作成手順
- npm公開プロセス
- トラブルシューティング
- ⚠️ 重要な注意事項（手動でchangeset versionを実行しない等）
