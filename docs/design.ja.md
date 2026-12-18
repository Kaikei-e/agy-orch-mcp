# agy-orch-mcp 設計ドキュメント・実装意図・運用指針

> 最終更新: 2026-12-02

本ドキュメントは、Google Antigravity CLI (`agy`) を外部の MCP（Model Context Protocol）クライアントから実行エンジンとして活用するためのローカル連携ブリッジ `agy-orch-mcp` の設計思想、デュアルトランスポート（`cli` / `acp`）アーキテクチャ、安全制御、および検証状況をまとめたものです。

---

## 1. 目的と agy-first 運用体制

`agy-orch-mcp` は、Codex CLI / IDE や Claude Code などの外部フロンティアホスト環境とローカルの無改変 `agy` バイナリを stdio 経由で接続し、効率的かつ安全なタスク委譲を実現する独立オープンソースの Model Context Protocol サーバーです（Google の公式製品ではありません）。

2026 年 12 月 1 日改定の Google Antigravity 利用規約（[Section 6](https://antigravity.google/terms)）では、有効なアカウント上で無改変の `agy` バイナリを公式インターフェース（`agy -p` headless モードおよび `agy acp`）経由で委譲実行することが明示的に許可されています。一方、OAuth トークンの抽出・シム化や外部エージェント向けの生 API プロキシ化は禁止されており、違反時の措置は Antigravity アクセスのみに適用されます（広範な Google アカウントには影響しません）。

### 役割分担の原則

- **外部フロンティアホスト（オーケストレーター）**:
  高レベルのタスク分解、方針決定、15 分以内の再開可能なターンを単位とした指示パケットの策定、およびワーカーから返却された最終差分（`git diff`）や機械抽出されたコマンド台帳（`verified_outputs`）のレビューを担当します。ホスト自身が広範なリポジトリ走査やファイル編集を直接行うことは避け、作業を委譲します。
- **Antigravity CLI ワーカー（実行エンジン）**:
  `agy-orch-mcp` 経由で呼び出されるローカルの `agy` が、コードベース調査、Web 仕様調査、実装、テスト作成・実行、セルフ修正ループを担当します。
- **再帰・逆委譲の禁止**:
  委譲を受けた `agy` ワーカーは、利用可能なネイティブツールを直接使用して作業を完結させます。自身から `agy-orch-mcp` を再帰的に呼び出したり、外部ホストへ作業を差し戻してはなりません。

---

## 2. サーバーアーキテクチャとモジュール構成

`agy-orch-mcp` は TypeScript（`typescript@^7.0.2`）で実装され、公式の `@modelcontextprotocol/server`（`^2.4.0`、MCP `2026-07-28` 準拠）を利用した stdio 通信ベースの単一プロセスサーバーとして動作します。実行トランスポートとして、既定の **`cli`**（ターンごとの `agy -p --output-format stream-json`）と、オプトインの常駐 **`acp`**（`agy acp --stdio` プール）の 2 系統を備えています。

### データフロー

```text
[MCP Client (Claude Code / Codex CLI / IDE)]
              │
              ▼ (stdio: JSON-RPC 2.0 / MCP 2026-07-28 + optional Tasks)
       [src/index.ts] (CLI エントリポイント / --doctor / --install-guard / shutdown)
              │
              ▼
      [src/server.ts] (McpServer, instructions, Tasks 拡張, 5 ツール登録, 環境 GC)
              │
              ├──▶ [src/config.ts] / [src/policy.ts] (環境変数・モデル slug・パス検証)
              ├──▶ [src/tasks.ts] (io.modelcontextprotocol/tasks: tasks/get, tasks/cancel)
              ├──▶ [src/tools/antigravity-batch.ts] ─▶ [src/runtime/scheduler.ts]
              │      ├──▶ [src/workspace/*] (分離 Git worktree + 統合 final.patch)
              │      ├──▶ [src/gates/*] (argv 配列ゲート実行)
              │      └──▶ [src/workers/antigravity-worker.ts] (自動再開・キュー・tier ルーティング)
              ├──▶ [src/tools/antigravity-fetch.ts] ─▶ [src/artifacts/*] (成果物・保持/trash 回収)
              │
              ▼
       [src/agy.ts] (共通ディスパッチ, preflight, 環境分離, フォールバック判定)
         │                                       │
         │ AGY_MCP_TRANSPORT=cli                 │ AGY_MCP_TRANSPORT=acp
         │ (または structured / "/" フォールバック) │
         ▼                                       ▼
   [src/process.ts]                       [src/acp/run-acp.ts]
   (子プロセス起動, FIFO キュー,            (session/cancel 15分上限, fail-closed 権限,
    会話UUIDロック, 強制終了)                executor error / -32002,-32603 判定)
         │                                       │
         ▼                                       ▼
   [agy -p --output-format stream-json]   [src/acp/pool.ts] + [src/acp/client.ts]
   + [src/stream.ts]                      (safe/sandbox/full 分離常駐 `agy acp --stdio`,
                                           ウォームセッション再利用, アイドル回収)
         │                                       │
         └──────────────┬────────────────────────┘
                        ▼ (RunResult + verified_outputs + transcript 補完)
                 [src/result.ts] (文字数制限, response_outline, resource_link)
                        │
                        ▼ (stdio: JSON-RPC Result / Task Handle)
                   [MCP Client]
```

### モジュール一覧と責務

| モジュール                                                                                       | 責務                                                                                                                                              | 主なテスト                                                                                                                                                                |
| :----------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`src/index.ts`](../src/index.ts)                                                                | サーバー起動、stdio 接続、`--doctor`（CLI/ACP/ガード/権限監査/会話整理案内）、`--install-guard` / `--uninstall-guard`                             | [`test/cli-guard-doctor.test.mjs`](../test/cli-guard-doctor.test.mjs)                                                                                                     |
| [`src/server.ts`](../src/server.ts)                                                              | MCP 初期化 `instructions`、5 ツール登録、`ToolAnnotations`、進捗ハートビート、コンテキスト累積管理、定期環境 GC                                   | [`test/mcp.test.mjs`](../test/mcp.test.mjs)                                                                                                                               |
| [`src/config.ts`](../src/config.ts)                                                              | 環境変数解決・境界チェック、モデル既定値、トランスポート設定、`AGY_MCP_STORAGE_DIR` / `AGY_ORCH_STORAGE_DIR` 解決                                 | [`test/config.test.mjs`](../test/config.test.mjs), [`test/core.test.mjs`](../test/core.test.mjs)                                                                          |
| [`src/policy.ts`](../src/policy.ts)                                                              | モデル slug の安全検証（先頭ハイフン禁止、空白・NUL 除外）                                                                                        | [`test/policy.test.mjs`](../test/policy.test.mjs)                                                                                                                         |
| [`src/agy.ts`](../src/agy.ts)                                                                    | CLI / ACP 振り分け、引数構築、`stream-json` 解析、ステータス分類（`TIMEOUT` / `CONVERSATION_NOT_FOUND` / `PERMISSION_DENIED` / `EMPTY_RESPONSE`） | [`test/core.test.mjs`](../test/core.test.mjs)                                                                                                                             |
| [`src/process.ts`](../src/process.ts)                                                            | `agy -p` 子プロセス管理、プロセスグループ終了、同時実行スロット + FIFO キュー、会話 UUID ロック                                                   | [`test/process.test.mjs`](../test/process.test.mjs)                                                                                                                       |
| [`src/acp/`](../src/acp/index.ts)                                                                | 依存ゼロ NDJSON JSON-RPC 2.0 ACP クライアント（`protocol.ts`、`client.ts`、`pool.ts`、`ledger.ts`、`run-acp.ts`）                                 | [`test/acp.test.mjs`](../test/acp.test.mjs)                                                                                                                               |
| [`src/guard.ts`](../src/guard.ts) / `guard-hook.ts`                                              | `~/.gemini/config/hooks.json` 管理、コマンドガード評価、サブエージェントモデル/tier 制御、`FIXED_DENY_RULES`                                      | [`test/guard.test.mjs`](../test/guard.test.mjs)                                                                                                                           |
| [`src/isolation.ts`](../src/isolation.ts)                                                        | 会話単位環境分離、共有キャッシュ、サンドボックス用 `0o700` 一時ディレクトリ自動リダイレクト、起動時/毎時 GC                                       | [`test/isolation.test.mjs`](../test/isolation.test.mjs)                                                                                                                   |
| [`src/stream.ts`](../src/stream.ts) / `transcript.ts`                                            | `verified_outputs` 抽出および会話 transcript からの最終ステップ拒否コマンド補完                                                                   | [`test/stream.test.mjs`](../test/stream.test.mjs), [`test/transcript.test.mjs`](../test/transcript.test.mjs)                                                              |
| [`src/result.ts`](../src/result.ts)                                                              | `structuredContent` 生成、`maxOutputChars` 切り詰め、`response_outline` および `resource_link` 付与                                               | [`test/result.test.mjs`](../test/result.test.mjs)                                                                                                                         |
| [`src/tasks.ts`](../src/tasks.ts)                                                                | MCP Tasks 拡張（`io.modelcontextprotocol/tasks`, `2026-07-28`）のクライアント capability ゲート実装                                               | [`test/tasks.test.mjs`](../test/tasks.test.mjs)                                                                                                                           |
| [`src/runtime/`](../src/runtime/scheduler.ts) / `workers/` / `workspace/` / `gates/` / `digest/` | `antigravity_batch` DAG スケジューラ、worktree 分離、ゲート実行、失敗分類・tier エスカレーション、ダイジェスト圧縮                                | [`test/scheduler.test.mjs`](../test/scheduler.test.mjs), [`test/workers.test.mjs`](../test/workers.test.mjs), [`test/mcp_batch.test.mjs`](../test/mcp_batch.test.mjs)     |
| [`src/artifacts/`](../src/artifacts/store.ts) / `tools/antigravity-fetch.ts`                     | 成果物ストア、論理セレクタ取得、`trash/` 削除・クラッシュ復旧を含む保持管理                                                                       | [`test/artifacts.test.mjs`](../test/artifacts.test.mjs), [`test/retention.test.mjs`](../test/retention.test.mjs), [`test/mcp_fetch.test.mjs`](../test/mcp_fetch.test.mjs) |

---

## 3. 指示パケット、会話再利用、並列実行、バッチ、MCP Tasks

### 構造化指示パケット (Task Packet)

1 ターン 15 分上限（`timeout_seconds` 既定・最大 `900`）に収まる再開可能な単位で `antigravity_run` を呼び出します：

1. **ゴール (Goal)**: 達成すべき目的と作業範囲
2. **スコープとファイルの所有権 (Scope & File Ownership)**: 編集を許可するファイルと、触れてはならないファイルの明示
3. **制約条件とテスト計画 (Constraints & Test Plan)**: コーディング規約、必須テストコマンド（`--install-guard` が禁止シェル構文に書き換えヒントを返すため「1 回の呼び出しにつき 1 つの単純なコマンド」のみ明記）
4. **返却すべきハンドオフ (Compact Handoff & Evidence)**: 変更ファイル、参照 URL と要点、残存ブロッカー（または `return_mode: "structured"`）。コマンド実行エビデンスは機械抽出の `verified_outputs` を信頼します

### 会話 ID の再利用・並列化・FIFO キュー

- **継続実行**: 同じタスクの直接の続きや `TIMEOUT`（`resumable: true`）からの再開にのみ、`conversation_id` を明示して `antigravity_continue` を使用します。独立したタスク、コンテキスト閾値超過（`context.rotate_recommended: true`）、および `CONVERSATION_NOT_FOUND` 時は新しい `antigravity_run` を開始します。
- **並列実行とスロット待機**:
  - サーバー既定で最大 8 件まで並列実行できます（`AGY_MCP_MAX_CONCURRENT`、範囲 1〜32）。
  - 全スロット使用中は既定（`queue_timeout_seconds: 0`）で即座に `BUSY` を返しますが、`queue_timeout_seconds`（`0`〜`900`）を指定すると FIFO キューで空きスロットを待機し、進捗通知（`Queued for an agy slot (position N)`）と `queue_wait_seconds` を返します。同一会話 ID への重複呼び出しは常に即座に `BUSY` を返します。
  - 全ツールが `annotations.readOnlyHint: true` / `destructiveHint: false` を広告するため、Claude Code（`isConcurrencySafe()`）および Codex（`supports_parallel_tool_calls = true`）の双方で同一ターン内の並列ディスパッチが可能です。
- **並列コード変更 (`antigravity_batch` / `antigravity_fetch`)**:
  - 同一リポジトリへの並列コード変更には `antigravity_batch` を使用します。各タスクを独立した Git worktree で実行し、検証済み変更を `final.patch` 成果物として統合するためホスト作業ツリーを直接変更しません。
  - ワーカーの 1 ターン上限は 15 分（`900,000` ms）で、上限到達時は同一 worktree・同一会話のまま自動再開されます。またスロット不足時は FIFO キューで待機し、残余の `BUSY` も `TRANSIENT_INFRA` に分類して同一 tier で再試行します。
- **MCP Tasks 拡張 (`io.modelcontextprotocol/tasks`, revision `2026-07-28`)**:
  - 既定有効（`AGY_MCP_TASKS=auto`、`off` で無効化）。リクエスト単位のクライアント capability 広告で厳密にゲートされるため、ネイティブ対応した **Claude Code v2.1.319+** はタスクハンドルを受け取り `tasks/get` でバックグラウンド実行でき（`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`、`CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND=1`、`CLAUDE_CODE_DISABLE_MCP_TASKS=1` で制御可能）、Tasks ポーリング未対応の **OpenAI Codex** は自動的に同期呼び出しのまま安全に動作します。

---

## 4. 主要機能の設計意図

| 機能・変更項目                                                                              | 設計意図 (Why)                                                                                                                                                                                                                                                                                                                                                                                     | 検証内容 (Verification)                                                                                                                                                                                                                                                 |
| :------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **デュアルトランスポート (`cli` / 常駐 `acp` プール)**                                      | `cli`（`-p stream-json`）の安定性を既定としつつ、オプトインの `AGY_MCP_TRANSPORT=acp`（[`agy acp --stdio`](https://antigravity.google/docs/acp)）で言語サーバーとウォームセッションを `run`/`continue`/`batch` 間で再利用しコールドブートを排除するため。`--json-schema`（`return_mode: "structured"`）および `/` 開始プロンプト（`--disable-slash-commands`）は自動フォールバックで互換性を担保。 | [`test/acp.test.mjs`](../test/acp.test.mjs) および [`test/mcp.test.mjs`](../test/mcp.test.mjs) にてプール分離（`safe`/`sandbox`/`full`）、`session/cancel` タイムアウト、fail-closed 権限拒否、`-32002`/`-32603`、`⚠ agent executor error:`、自動フォールバックを検証。 |
| **モデル階層 (`helium` / `hydrogen` / `neon-xhigh`)**                                       | 既定モデルを Antigravity の Gemini Helium High（CLI slug `gemini-helium-high`）へ更新。サブエージェント / `fast` ワーカー既定は `gemini-4-hydrogen-high`、`reasoning` エスカレーション先は `gemini-4-neon-xhigh` のまま。`resolveSubagentTier` で `hydrogen`/`argon`/`flash` → `"flash"`、`flash_lite` → `"flash_lite"`、その他（`helium` / `neon` 含む）→ `"pro"` にマッピング。                  | [`test/config.test.mjs`](../test/config.test.mjs), [`test/guard.test.mjs`](../test/guard.test.mjs), [`test/workers.test.mjs`](../test/workers.test.mjs), [`test/scheduler.test.mjs`](../test/scheduler.test.mjs) で解決・ルーティングを検証。                           |
| **`agy` v1.5.21 対応 (`mode: "auto"`, `effort: "xhigh"\|"max"`, `CONVERSATION_NOT_FOUND`)** | `agy` v1.5.7+ の `auto` モード、v1.5.20+ の拡張 `effort` および不明会話 ID での非ゼロ終了に対応し、CLI・ACP 双方で `CONVERSATION_NOT_FOUND` を統一分類するため。                                                                                                                                                                                                                                   | [`test/core.test.mjs`](../test/core.test.mjs), [`test/acp.test.mjs`](../test/acp.test.mjs), [`test/mcp.test.mjs`](../test/mcp.test.mjs) で検証。                                                                                                                        |
| **コマンドガード (`--install-guard`) と `--doctor`**                                        | headless 実行時のリモート変更（`git push`・変更系 `gh`）と禁止シェル構文を理由付きで `"deny"` し、その他は `"deny_unless_prior_grant"`（headless で自動承認される `"ask"` は不使用、未設定時は空出力で棄権）で安全にガイドするため。`--doctor` では ACP 可否・権限監査・`agy conversations clean`/`compact` 案内を一括確認。                                                                       | [`test/guard.test.mjs`](../test/guard.test.mjs), [`test/cli-guard-doctor.test.mjs`](../test/cli-guard-doctor.test.mjs), [`test/settings-audit.test.mjs`](../test/settings-audit.test.mjs) で検証。                                                                      |
| **会話単位環境分離とサンドボックス自動リダイレクト**                                        | 並列・継続実行間のグローバルツール導入競合を防ぎつつ、`AGY_MCP_CACHE_ROOT` で純粋キャッシュを共有。`autonomy: "sandbox"` または `mode: "auto"` 時にルートが `/tmp`・ワークスペース外なら、シンボリックリンク/所有者検証済みの `0o700` 一時ディレクトリへ自動リダイレクトし起動時・毎時 GC。                                                                                                        | [`test/isolation.test.mjs`](../test/isolation.test.mjs) でパス検証・リダイレクト・GC を検証。                                                                                                                                                                           |
| **機械抽出 `verified_outputs` と出力長境界制御**                                            | モデルの自己申告に依存せずコマンド実行記録を検証し、`AGY_MCP_MAX_OUTPUT_CHARS` 超過時も全文を `response_artifact.path` へ退避しつつ `response_outline` と `resource_link` で選択参照可能にするため。                                                                                                                                                                                               | [`test/stream.test.mjs`](../test/stream.test.mjs), [`test/acp.test.mjs`](../test/acp.test.mjs), [`test/result.test.mjs`](../test/result.test.mjs) で検証。                                                                                                              |
| **成果物保持管理と `trash/` 完全削除**                                                      | 期限切れ・上限超過のランを `trash/` へ原子的に移動した後 `rmSync` で確実に削除し、クラッシュで残存した孤立 `trash/` エントリも起動時に回収するため。                                                                                                                                                                                                                                               | [`test/retention.test.mjs`](../test/retention.test.mjs) で検証。                                                                                                                                                                                                        |

---

## 5. 設定と運用の制約事項

設定可能な全環境変数の一覧と設定例については [`README.ja.md#設定一覧`](../README.ja.md#設定一覧) を参照してください。運用上の重要制約は以下の通りです：

- **ワークスペース制限とサンドボックス**:
  `AGY_MCP_ALLOWED_ROOT` は指定ディレクトリ配下にワークスペースの正規化パスを制限する**選択境界の制約**であり、OS レベルのサンドボックスではありません。
- **実行モードとセキュリティ境界**:
  `mode`（`plan` / `accept-edits` / `auto`、既定 `plan`）はモデルおよび CLI への意図伝達であり、`auto` は OS サンドボックス利用可能時に `agy` のサンドボックス付き自動実行モードを要求します。`mode` 単独を OS レベルのセキュリティ境界として依存せず、権限境界は `autonomy`（`safe` / `sandbox` / `full`）およびコマンドガード（`--install-guard`）で管理します。
- **パーミッション継承と `agy` v1.5.10+ サンドボックス既定ブロック**:
  既定の `autonomy: "safe"` は `agy` 側の信頼・承認ルールを継承し、読み取り専用を保証しません。`autonomy: "sandbox"` では `agy` v1.5.10 以降、既定で `~/.config`（`XDG_CONFIG_HOME`）、`~/.git-credentials`、`~/.docker`、`~/.kube`、`~/_netrc` がブロックされます（標準の Git / Go / npm / Python 設定は読み取り可能）。
- **ACP トランスポートと `--install-guard`**:
  `agy acp` は `--settings` フラグを受け取らないため、`AGY_MCP_TRANSPORT=acp` 利用時は固定の禁止ルールを `AGY_ORCH_MCP_GUARD=1` 経由で適用できるよう `agy-orch-mcp --install-guard` の導入を推奨します。
- **15 分ターン上限とクライアントタイムアウト**:
  `timeout_seconds` は既定・最大ともに `900` 秒（範囲 `10`〜`900` 秒）です。`cli` では `--print-timeout` + 60 秒猶予、`acp` では `session/cancel` + 猶予時間後に強制終了し、`TIMEOUT`（`resumable: true`）を返します。Codex など同期呼び出しクライアントでは、サーバー側の期限（およびキュー待機やバッチ全体上限）を上回る `tool_timeout_sec`（通常 `3660`、`antigravity_batch` は 2 時間予算に合わせ `7260`）を設定してください。
- **会話履歴の定期整理**:
  `agy` v1.5.15 以降は 500 件超の保存済み会話が自動削除されないため、定期的に `agy conversations clean` または `agy conversations compact` を実行してください（`--doctor` でも案内を表示します）。
- **個人用設定ファイルの保護**:
  `.mcp.json`、`.codex/`、`.claude/settings.local.json` などの個人環境依存設定は Git 管理対象から除外し、`.gitignore` に登録します。

---

## 6. テスト構成と検証状況

本リポジトリでは Node.js ネイティブテストランナー（`node --test test/*.test.mjs`）とモックフィクスチャ（[`test/fixtures/agy.mjs`](../test/fixtures/agy.mjs)、[`test/fixtures/fake-agy-acp.mjs`](../test/fixtures/fake-agy-acp.mjs) 等）を用い、全 35 テストファイルで CLI / ACP / MCP / バッチ / ガード / 分離 / 成果物保持を自動検証しています。

### 検証状況（2026-12-02 時点）

- **型検査**: `pnpm check`（`tsc --noEmit`、終了コード 0）
- **自動テスト**: `pnpm test` にて **340 / 340 件のテストが通過**（0 failed, 0 skipped）
- **フォーマット検査**: `pnpm format:check`（`prettier@^3.10.1`、通過）
- **CI マトリクス**: GitHub Actions（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)）にて `ubuntu-latest` / `macos-latest` × Node **22 / 24 / 26 Active LTS**、`pnpm@12.25.1` で検証

---

## 7. 現在のステータスと残存・任意項目

### 完了した項目

- [x] `cli`（`agy -p`）およびオプトイン常駐 `acp`（`agy acp --stdio`）デュアルトランスポートの実装と自動テスト
- [x] `agy` v1.5.21 対応（`mode: "auto"`、`effort: "xhigh"|"max"`、`CONVERSATION_NOT_FOUND`、サンドボックス環境リダイレクト、`--doctor` ACP 検証と会話整理案内）
- [x] モデル既定値の更新（`gemini-helium-high` / `gemini-4-hydrogen-high` / `gemini-4-neon-xhigh`）と `resolveSubagentTier`・`Scheduler` ルーティング・バッチ `BUSY` 待機/分類・`trash/` 保持削除の修正
- [x] コマンドガード（`--install-guard`）、会話単位環境分離、共有キャッシュ、機械抽出 `verified_outputs`、構造化ハンドオフ、MCP Tasks（`2026-07-28`）、`antigravity_batch` / `antigravity_fetch` の統合
- [x] 全 340 件の自動テスト、型検査、フォーマット検査、Node 22/24/26 CI 整備およびドキュメント更新

### 未実施・任意の項目

1. **Phase 6 セマンティック圧縮（任意・未実装）**: 決定論的トリミング（`src/digest/deterministic.ts`）でトークン予算制御を完結しているため未実装です。
2. **Phase 7 実ホストベンチマーク（20+20 トレース未実施）**: 合成フィクスチャによるパーサー検証のみ完了しており、実運用の Codex / Claude Code 各 20 件のトレース収集は未実施です。
3. **実環境スモークテスト（任意）**: 認証済みアカウントで `pnpm run probe` を手動実行することで実 CLI との疎通を確認できます（クォータ消費を伴うため CI 対象外）。
