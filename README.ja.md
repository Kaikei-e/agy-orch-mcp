# agy-orch-mcp

[English](README.md) · [設計ドキュメント](docs/design.ja.md) · [Apache-2.0](LICENSE)

`agy-orch-mcp` は、MCP クライアントから Google Antigravity CLI (`agy`) にタスクを委譲するための、ローカル [Model Context Protocol](https://modelcontextprotocol.io/) サーバーです。stdio で通信し、無改変の `agy` バイナリを公式インターフェース（既定の `agy -p` headless モード、またはオプトインの常駐 `agy acp --stdio` ワーカー）経由で実行して、結果を構造化された MCP コンテンツとして返します。

個人のローカル利用を主目的にしつつ OSS として公開している独立プロジェクトであり、Google の公式製品ではありません。また、Antigravity 側のアカウント、ワークスペースの信頼設定、権限設定を置き換えるものでもありません。2026 年 12 月 1 日改定の Google Antigravity 利用規約（[Section 6](https://antigravity.google/terms)）では、有効なアカウント上で無改変の `agy` バイナリを公式インターフェース（`agy -p` headless モードおよび `agy acp`）経由で委譲実行することが明示的に許可されています。一方、OAuth トークンの抽出・シム化、外部エージェントループ向けの生 API プロキシ化、およびアカウント権限の共有・プーリングは引き続き禁止されています（規約違反時の措置は Antigravity アクセスのみに適用され、広範な Google アカウントには影響しません）。

## 概要と agy-first 運用モデル

詳細なアーキテクチャ、設計意図、および検証計画については [docs/design.ja.md](docs/design.ja.md) を参照してください。

`agy-orch-mcp` は **agy-first** の役割分担を前提として設計されています：

- **外部フロンティアホスト**: Codex CLI / IDE や Claude Code などの外部ホスト環境は、高次のオーケストレーターとして振る舞います。タスクの分割、構造化された指示パケットの作成、最終差分（diff）およびエビデンスのレビューに専念し、直接の広範な調査やコード編集を避けます。
- **Antigravity 実行エンジン**: ローカルの Antigravity CLI (`agy`) が主実行エンジンとなり、リポジトリ調査、Web 仕様調査、実装、テスト実行、セルフ修正ループを担当します。
- **再帰・逆委譲の禁止**: 委譲を受けた Antigravity CLI セッションは、提供されているネイティブツールを用いて直接タスクを完了します。自身から `agy-orch-mcp` を再帰的に呼び出したり、外部ホストへ作業を差し戻してはなりません。
- **委譲ガイダンスとホスト機能**: サーバーは初期化時の instructions およびツール説明を通じて、ホストが Antigravity へタスクを委譲するよう誘導します。これは既定の運用方針を示すガイダンスであり、ホストが持つ他の組み込みツールを強制的に無効化するものではありません。

## 提供するツール

| MCP ツール             | 提供状態   | 用途                                                                                                                     |
| ---------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| `antigravity_run`      | 既定       | 新しい Antigravity 会話を開始します。CLI が返した場合は `conversation_id` も返します。                                   |
| `antigravity_continue` | 既定       | 必須の `conversation_id` で会話を継続します。同じ会話の直接の続きにのみ使い、新しいタスクは `run` で開始します。         |
| `antigravity_models`   | 既定       | `agy models` を実行して CLI の出力を返します。モデルターンは開始しませんが、Antigravity に接続する場合があります。       |
| `antigravity_batch`    | オプトイン | 分離された Git worktree 上で検証ゲート付きのマルチタスク DAG を実行し、成果物のみの `final.patch` を生成します。         |
| `antigravity_fetch`    | オプトイン | 論理セレクタにより成果物（stdout、stderr、patch、digest、manifest、request、plan、events）のスライスを安全に取得します。 |

`run` と `continue` は、プロンプト、絶対パスのワークスペース、任意の `model`・`effort`（`low`、`medium`、`high`、`xhigh`、`max`）、`mode`（`plan`、`accept-edits`、`auto`）、`autonomy`、1 ターンあたりの上限時間（`timeout_seconds`、10〜900、既定 900）、スロット待機時間（`queue_timeout_seconds`、0〜900、既定 0）、および `return_mode`（`raw`、`digest`、`structured`）を受け取ります。オプトインのツール（`antigravity_batch` と `antigravity_fetch`）は `AGY_MCP_ENABLE_BATCH=true` および `AGY_MCP_ENABLE_FETCH=true`（または `AGY_MCP_TOOL_SURFACE=batch`）で有効化します。

### モデルの選定と優先順位

モデルの決定順序（優先順位）は以下の通りです：

1. ツール呼び出し時（`antigravity_run` / `antigravity_continue`）に明示された `model` 引数
2. サーバー環境変数 `AGY_MCP_DEFAULT_MODEL`（設定されている場合）
3. サーバー組み込みの既定モデル（`gemini-helium-high`）

サブエージェントおよびバッチワーカーのモデル解決は以下の通りです：

- `AGY_MCP_SUBAGENT_MODEL` の既定値は `gemini-4-hydrogen-high`（廃止された `gemini-4-argon-medium` の後継）です。`--install-guard` フックが導入されている場合、`agy-orch-mcp` 経由の `agy` セッションでは `SessionStart` のシステムメッセージ注入および `PreToolUse` の引数上書きにより、`swarm`（`action: "add"`）のモデル未指定時は `AGY_MCP_SUBAGENT_MODEL` が、`invoke_subagent` の `Model` 未指定 / `"inherit"` 時は対応するサブエージェント tier（`flash_lite` を含む場合は `"flash_lite"`、`hydrogen` / `argon` / `flash` は `"flash"`、それ以外は `"pro"`）が自動的に適用されます。
- `antigravity_batch` では、`fast` tier ワーカーの既定値は `AGY_MCP_FAST_MODEL`（未設定時は `AGY_MCP_SUBAGENT_MODEL` = `gemini-4-hydrogen-high`）、`reasoning` tier ワーカー（およびエスカレーション先）の既定値は `AGY_MCP_REASONING_MODEL`（既定 `gemini-4-neon-xhigh`）となります。reasoning tier が fast tier と同じモデルに解決される場合、エスカレーションは行いません。

利用可能なモデル slug は `antigravity_models` で事前に取得し、キャッシュまたは設定に利用してください。

### トランスポート (`AGY_MCP_TRANSPORT=cli|acp`)

ブリッジは 2 種類の公式 `agy` トランスポートに対応しています：

- **`cli`（既定）**: ターンごとに `agy -p --output-format stream-json` を起動します。
- **`acp`（オプトイン）**: `AGY_MCP_TRANSPORT=acp` を設定すると、依存ゼロの NDJSON JSON-RPC 2.0 クライアントにより常駐 [`agy acp --stdio`](https://antigravity.google/docs/acp) ワーカープールを利用します（アイドル回収タイムアウトは `AGY_MCP_ACP_IDLE_TIMEOUT_SEC`、既定 `300` 秒、範囲 `10`〜`3600` 秒）。
  - `antigravity_run`、`antigravity_continue`、`antigravity_batch` をまたいで常駐言語サーバーワーカーとウォームセッションを再利用し、ターンごとのコールドブートを削減します。
  - **ワークスペース単位のワーカー**: `agy acp` はプロセスの作業ディレクトリを追加のワークスペースルートとして扱い、その `.agents/hooks.json`・rules・skills・`AGENTS.md`・`GEMINI.md` を全セッションに読み込みます。そのため各ワーカーは要求されたワークスペースで起動してそのワークスペース専用となり、リポジトリのハーネスは自身のターンにだけ適用され、別ワークスペースやバッチ worktree に混入しません。`AGY_MCP_MAX_CONCURRENT` を超えるアイドルワーカーは最も古く使われたものから回収します。
  - **`-p` CLI トランスポートへの自動フォールバック**: `agy acp` は `--json-schema`、`--disable-slash-commands`、`--settings` を持たないため、`return_mode: "structured"` を指定したターン、`/` で始まるプロンプトのターン、およびガードフック未導入時（または `AGY_MCP_GUARD=off` かつ高リスクな allow ルール存在時）の非 `full` ターンは自動的に `-p` CLI トランスポートへフォールバックします。
  - **機能パリティと安全制御**: `timeout_seconds`（最大 15 分）の上限は `session/cancel`（および猶予後の強制終了）で適用して `status: "TIMEOUT"`・`resumable: true` を返します。また、`safe` / `sandbox`（`--sandbox`）/ `full`（`--dangerously-skip-permissions`）でワーカープールを分離し、`AGY_ORCH_MCP_GUARD=1`（`~/.gemini/config/hooks.json` で有効）およびフェイルクローズな `session/request_permission` 応答（ACP ワーカーには `AGY_ORCH_MCP_PERMISSION_BROKER=acp` を渡し、ガードフックは許可依存のコマンドをブリッジの判断に委ねる。`safe` は `&&`/`||`/`;`/`|` で区切った全セグメントが `~/.gemini/antigravity-cli/settings.json` の `permissions.allow` に一致し、deny 規則に当たらず、リダイレクトやコマンド置換を含まないシェルコマンドだけを承認する。それ以外の `safe`・`sandbox`・`mode: "plan"` およびリモート変更コマンドでは拒否/キャンセルし、未知のエージェント要求には `-32601` を即答してサブエージェントのハングを防止）を適用します。さらに、過大な NDJSON フレームは `OUTPUT_LIMIT` で即座に失敗させ、セッション不在の `-32002` / `-32603` エラーを `CONVERSATION_NOT_FOUND` に分類し、`⚠ agent executor error:` チャンクを検出して静かな `end_turn` 失敗を `ERROR` として扱います。非 `full` ターンを常駐 ACP プールで実行するには `agy-orch-mcp --install-guard` を導入してください。

### 安全性、ワークスペースの境界、ブリッジによるステータス分類

既定のリクエスト設定は `mode: "plan"` および `autonomy: "safe"` です。

- `safe` は `agy` で設定されたワークスペースの信頼とパーミッションを継承します。これは**読み取り専用を保証するものではありません**。
- ワーカーから返却される出力は未検証です。モデルの散文応答に書かれたコマンドではなく、機械抽出された `verified_outputs` 台帳および `git diff` を確認してください。
- `mode`（`plan`、`accept-edits`、`auto`、既定 `plan`）はエージェントへの意図伝達です（`auto` は OS サンドボックスが利用可能な場合に `agy` のサンドボックス付き自動実行モードを要求します）。`mode` は意図を示すものであり、単独で OS レベルのセキュリティ境界を提供するものではありません。
- `autonomy` はパーミッションの取り扱いを制御します：
  - `safe`（既定）: `agy` の信頼・パーミッション設定に加え、ブリッジの固定 deny ルールとコマンドガードを適用します。
  - `sandbox`: CLI のターミナルサンドボックス制限（`--sandbox`）を追加します。なお `agy` v1.5.10 以降のターミナルサンドボックスでは、既定で `~/.config`（`XDG_CONFIG_HOME`）、`~/.git-credentials`、`~/.docker`、`~/.kube`、`~/_netrc` へのアクセスがブロックされます（標準の Git / Go / npm / Python 設定は読み取り可能）。
  - `full`: CLI に `--dangerously-skip-permissions` を渡します。サーバー環境で `AGY_MCP_ALLOW_FULL_AUTONOMY=true` が設定されていない限り拒否されます。
- `AGY_MCP_ALLOWED_ROOT` を設定した場合、指定ルート配下の正規化パスのみをワークスペースとして許可します。これは**ワークスペースの選択のみを制限**するものであり、子プロセスのファイルシステムアクセスやネットワークアクセスを隔離（サンドボックス化）するものではありません。
- **コマンドガード (`--install-guard`)・サブエージェントモデル制御と固定 deny ルール**:
  - `agy-orch-mcp --install-guard` を実行すると、`~/.gemini/config/hooks.json` に環境変数ゲート付きのライフサイクルフック（名称 `agy-orch-mcp-guard`: `SessionStart` + `PreToolUse` の `run_command` / `swarm` / `invoke_subagent`）を追加します（既存の他フックは維持され、タイムスタンプ付きの `.bak` バックアップが作成されます）。`agy-orch-mcp --uninstall-guard` で削除できます。
  - フックはブリッジが `AGY_ORCH_MCP_GUARD=1` や `AGY_ORCH_MCP_SUBAGENT_MODEL` を設定したときのみ動作するため、通常の対話的な `agy` セッションには影響しません。本ガードは `"deny"` と `"deny_unless_prior_grant"` のみを使用します（headless モードで自動承認されてしまう `"ask"` は一切使用せず、ブリッジ環境変数が未設定のときは空出力を返して判定を棄権します）。
  - ガード有効時は、リモートを変更する `git` / `gh` 操作（`git push`、`gh pr` / `issue` / `repo` / `release` / `workflow` / `run` / `secret` / `variable` / `label` の変更系サブコマンド、明示的な `GET` なしの `gh api`。`sh -c`、`xargs`、`env`、`timeout` 等のラッパー経由を含む）およびクォートされていないリダイレクト・コマンド置換（`>`、`<`、`$(`、バッククォート）をワーカーが対処可能な理由付きで `"deny"` します。それ以外の全コマンドには `"deny_unless_prior_grant"`（パス付きバイナリ、Go テンプレート `{{`、未クォート括弧、環境変数プレフィックスに対する書き換えヒント付き）を返し、allow ルール不足で headless ターン全体が即終了するのを防ぎます。
  - また `cli` トランスポートの `safe` / `sandbox` 実行時には、常に固定の deny ルール（`command(git push)` および変更系 `command(gh ...)`）を `--settings` で渡します（ユーザーの allow リストとマージされます）。
  - `agy-orch-mcp --doctor` はガードフックの状態（`installed` / `missing` / `outdated`）、`agy acp --help` による ACP 利用可否、`~/.gemini/antigravity-cli/settings.json` のパーミッション監査（`high` / `medium` / `low`）、および会話履歴整理の案内（`agy` v1.5.15 以降、保存済み会話が 500 件を超えても自動削除されなくなったため定期的な `agy conversations clean` / `compact` を推奨）を表示します。`AGY_MCP_GUARD=off` でコマンドガードを無効化できます。
- **会話単位の環境分離 (`AGY_MCP_ENV_ISOLATION`)**:
  - `AGY_MCP_ENV_ISOLATION=full`（既定）| `install` | `off`、ルート `AGY_MCP_ENV_ROOT`（既定 `<XDG_STATE_HOME または ~/.local/state>/agy-orch/env`）、および共有キャッシュルート `AGY_MCP_CACHE_ROOT`（既定 `<dirname(AGY_MCP_ENV_ROOT)>/cache`、すなわち `<XDG_STATE_HOME または ~/.local/state>/agy-orch/cache`）で制御します。会話ごとに 1 ディレクトリ（`<AGY_MCP_ENV_ROOT>/<conversation_id>`）を作成して `antigravity_continue` で再利用し、ターン開始時と終了時に `mtime` を更新します。`conversation_id` が得られず終了・失敗・キャンセルされた場合の `pending-*` ディレクトリは即座に削除され、残存した `pending-*`（1 時間超）と非アクティブな会話ディレクトリ（`AGY_MCP_ENV_TTL_HOURS` 超、既定 `24`、範囲 `1`–`720`）はサーバー起動時および 1 時間ごとに GC されます。
  - **サンドボックスとの互換性**: `autonomy: "sandbox"` または `mode: "auto"` 実行時に、`AGY_MCP_ENV_ROOT` または `AGY_MCP_CACHE_ROOT` が `os.tmpdir()`（`/tmp`）およびワークスペース外にある場合、シンボリックリンクおよび所有者検証済みのユーザー専用 `0o700` 一時ディレクトリ（`os.tmpdir()` 配下）へ自動リダイレクトされ、起動時および 1 時間ごとに `AGY_MCP_ENV_ROOT` とあわせて GC されます。
  - `install`（および `full`）で設定される変数: `GOBIN`、`npm_config_prefix`、`BUN_INSTALL`、`PNPM_HOME`、`CARGO_INSTALL_ROOT`、`PYTHONUSERBASE`、`CHOKIDAR_USEPOLLING=1`、`WATCHPACK_POLLING=true`（ファイルウォッチャーはポーリングを使用）、および各 `bin` ディレクトリを先頭に追加した `PATH`。
  - `full` で追加設定される変数: 会話単位に `GOPATH` と `CARGO_HOME` を維持しつつ、純粋なキャッシュは `AGY_MCP_CACHE_ROOT` 配下の共有サブディレクトリへ向けます: `GOCACHE`（`go-build`）、`GOMODCACHE`（`go-mod`）、`npm_config_cache`（`npm`）、`npm_config_store_dir`（`pnpm-store`）、`BUN_INSTALL_CACHE_DIR`（`bun`）、`PIP_CACHE_DIR`（`pip`）、`UV_CACHE_DIR`（`uv`）。なお、Go のビルドキャッシュ（`GOCACHE`）は数日間使われないエントリを自動で整理しますが、その他の共有キャッシュ（`go-mod`、`npm`、`pnpm-store`、`bun`、`pip`、`uv`）はブリッジによって削除されず、取得されたすべてのバージョンが保持されます。手動で削除するには `AGY_MCP_CACHE_ROOT` 配下のサブディレクトリを削除してください（読み取り専用の Go モジュールキャッシュは `GOMODCACHE=<AGY_MCP_CACHE_ROOT>/go-mod go clean -modcache` を実行するか、`chmod -R u+w` で書き込み権限を付与してから削除してください）。
  - トレードオフ: `full` モードでは `CARGO_HOME` が会話ごとに分離されるため Rust crate が会話ごとに再ダウンロードされ、`~/.cargo/config.toml` が参照されなくなります。ユーザーの Cargo 設定が必要な場合は `AGY_MCP_ENV_ISOLATION=install` を使用してください。
- **エビデンス・事前警告・ブリッジによるステータス分類**:
  - **機械抽出されたコマンド台帳 (`verified_outputs`)**: `agy` のイベントストリーム（または ACP の `tool_call` / `tool_call_update` 通知）からコマンド実行記録を機械抽出し、`verified_outputs`（`step_index`、`command`、`status` `completed` | `failed` | `denied` | `background` | `running`、`exit_code`、`output_tail`、`error`、`full_output_path`、`background_task_id`、`duration_seconds`）として返します。ホストは応答本文に引用されたコマンドではなく `verified_outputs` を信頼してください。
  - **構造化ハンドオフ (`return_mode: "structured"`)**: `--json-schema`（`src/handoff-schema.ts`: `summary`、`changes`、`verification`、`facts`、`side_effects`、`blockers`）を渡し、パース結果のオブジェクトを `handoff`（失敗時は `handoff_error`）として返します（生テキストも `response` に保持されます。`AGY_MCP_TRANSPORT=acp` 時も自動的に `-p` CLI トランスポートへフォールバックします）。
  - **事前警告 (`preflight_warnings`)**: プロンプト内に記載されたコマンドのうち allow リストで拒否されるもの、およびガードフックが未インストールの場合の警告を `preflight_warnings` に返します。新しい会話では、`agy` がエラーを出さずに読み飛ばすワークスペースのハーネス（有効な `trigger` フロントマター（`always_on`、`description` 付き `model_decision`、`globs` 付き `glob`、`manual`）を持たない `.agents/rules/*.md`、および JSON オブジェクトでない `.agents/hooks.json`）も警告します。`--doctor` は同じ監査を `AGY_MCP_DEFAULT_WORKSPACE` に対して行います。
  - **`CONVERSATION_NOT_FOUND`**: `agy -p`（v1.5.20 以降）が会話未検出の stderr とともに非ゼロ終了した場合、または `agy acp` がセッション未検出の JSON-RPC `-32002` / `-32603` を返した場合に分類されます。存在しない `conversation_id` の継続ではなく、新しい `antigravity_run` を開始してください。
  - **`PERMISSION_DENIED` と `denied_commands`**: `agy` が `denied_actions` を記録した場合（または ACP で権限要求を拒否した場合）、`status: "PERMISSION_DENIED"` に分類し、ストリーム / ACP 台帳と会話 transcript から拒否されたコマンドラインを `denied_commands`（最後のツール呼び出しとしてのみ現れる拒否を含む）として抽出し、`partial_response` と `workspace_changes` も付与します。
  - **コンテキストローテーション (`context`)**: run / continue の結果には `context`（ターン数と累積 `total_tokens`）が含まれます。`AGY_MCP_CONTEXT_ROTATE_TOKENS` を超えると `context.rotate_recommended` が `true` になり、簡潔な引き継ぎを付けた新しい `antigravity_run` の開始を推奨します。
  - **`EMPTY_RESPONSE`**: `agy` が `SUCCESS` で空の応答本文を返した場合、`status: "EMPTY_RESPONSE"` に分類し、`partial_response` と `workspace_changes` を返して再試行前の副作用確認を促します。

### 構造化指示パケット (Task Packet)

ホストが `antigravity_run` にタスクを委譲する際は、15 分以内の再開可能なターンに収まる構造化パケットを作成します。ガードフックが禁止構文に対してヒントを返すため、禁止シェル文字の長い一覧をプロンプトに書く必要はありません（「1 回の呼び出しにつき 1 つの単純なコマンド」という指示のみ維持してください）：

```json
{
  "prompt": "【ゴール】JWT 認証ミドルウェアを実装する。\n【スコープ】変更対象は src/auth.ts および test/auth.test.ts のみ。設定ファイルは変更禁止。\n【制約・受入基準】TypeScript の strict 規約に準拠し、1 回の呼び出しにつき 1 つの単純なコマンド（`pnpm test`）で検証すること。\n【ハンドオフ】変更内容、参照した外部 URL と要点、残存ブロッカーを報告すること。",
  "workspace": "/absolute/path/to/workspace",
  "mode": "accept-edits",
  "autonomy": "safe",
  "timeout_seconds": 900,
  "return_mode": "structured"
}
```

Web 調査ではワーカーに `search_web` だけを使わせます。ヘッドレスの `agy` にはページ本文を読むツールがないため、`curl`・`wget` などのシェルコマンドでのページ取得はパケットで禁止してください。`search_web` の `domain` 引数に一次情報のドメイン（公式ドキュメント、プロジェクトのリポジトリ、標準化団体やベンダーのサイト）を指定させ、そのドメインが出典として示された事実だけを確定扱いにし、事実ごとにクエリ・ドメイン・出典を報告させます：

```json
{
  "prompt": "【ゴール】Node.js の Active LTS / Maintenance LTS のメジャーバージョンと EOL 日を調べる。\n【方法】search_web のみを使い、domain に一次情報のドメイン（nodejs.org、github.com）を指定すること。そのドメインが出典の事実だけを確定とし、他サイトが出典の事実は同じ方法で裏付けること。curl・wget などのシェルコマンドでページを取得しないこと。\n【ハンドオフ】事実ごとのクエリ・ドメイン・出典と、裏付けの取れなかった事実。",
  "workspace": "/absolute/path/to/workspace",
  "mode": "plan",
  "autonomy": "safe"
}
```

## バッチオーケストレーション (`antigravity_batch` & `antigravity_fetch`)

`AGY_MCP_ENABLE_BATCH=true` および `AGY_MCP_ENABLE_FETCH=true`（または `AGY_MCP_TOOL_SURFACE=batch`）を有効化すると、マルチタスク DAG バッチ実行が利用できます：

- **分離 Worktree とパッチ成果物**: 各タスクは独立した Git worktree で実行され、検証後の変更は `final.patch` 成果物として保存されます（ホストの作業ツリーは直接変更されません）。`workspace.dirty_policy` は `"reject"` であり、クリーンな Git 作業ツリーが必要です。
- **所有権とゲート実行**: `task.owns` は編集許可パス（`owns ⊆ scope.include` かつ `owns ∩ scope.exclude = ∅`）を定義し、`gate.command` は明示的な引数配列（`string[]`）を受け取ります。
- **1 ターン上限と自動再開・スロット待機・モデル解決**: バッチワーカーの 1 ターンあたりのタイムアウトは `900,000` ms（15 分）に制限されます。ターンが上限に達した場合は、同じ worktree と同じ会話（`conversation_id`）のままブリッジが生成した再開プロンプトで自動的に継続実行され、`max_worker_calls` にカウントされます。バッチワーカーはスロット不足時に即座に `BUSY` で失敗せず FIFO キューで待機し（残余の `BUSY` 応答も同一 tier で再試行可能な `TRANSIENT_INFRA` に分類）、`AGY_MCP_TRANSPORT=acp` 時は常駐 ACP ワーカープールを共有します。また、`gemini-4-neon-xhigh` や `gemini-4-hydrogen-high` のように effort サフィックスを持つモデル slug には重複する `--effort` フラグを渡さず安全に解決します。

## 並列実行、タイムアウト、境界のあるエラー復旧

既定では最大 8 件まで `agy` を並列実行できます（`AGY_MCP_MAX_CONCURRENT`）。

- `antigravity_models` を含む全コマンドが同時実行数に数えられます。全スロット使用中は既定（`queue_timeout_seconds: 0`）では即座に `BUSY` を返しますが、`queue_timeout_seconds`（`0`〜`900`）を指定すると空きスロットが出るまで FIFO キューで待機し、キュー位置の進捗通知（`Queued for an agy slot (position N)`）と `queue_wait_seconds` を返します。
- 新規会話や異なる明示的な `conversation_id` のタスクは並列実行できます。同じ会話 ID への同時呼び出しは即座に `BUSY` を返します。
- 排他制御と上限は 1 つのサーバープロセス内で有効です。ワークスペースのファイル、認証情報、CLI の状態は共有されます。
- 全 MCP ツールは `annotations.readOnlyHint: true` および `annotations.destructiveHint: false` を宣言しており、ホスト側のツールスケジューラによる同一ターン内の並列ディスパッチを有効化しています：
  - **Claude Code**: `annotations.readOnlyHint: true` を内部の `isConcurrencySafe()` 判定にマッピングするため、同一メッセージ内で複数の `antigravity_run` や異なる `conversation_id` の `antigravity_continue` を発行するとそのまま並列実行されます（リレー用のサブエージェントは不要です。アップグレード後は実行中サーバーがアノテーションを広告するよう `pnpm build` で `dist` を再ビルドしてください）。Claude Code v2.1.319 以降は `io.modelcontextprotocol/tasks` をネイティブサポートしており、タスク対応呼び出しは自動的にバックグラウンド化され `tasks/get` でポーリングされます（フォアグラウンド完了待ちは `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND=1`、MCP Tasks 自体の無効化は `CLAUDE_CODE_DISABLE_MCP_TASKS=1` で制御可能）。同期 MCP 呼び出しについては 2 分超で自動的にバックグラウンドへ移行します（`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`、既定 `120000`、`0` で無効化）。
  - **OpenAI Codex CLI / IDE**: サーバー設定に `supports_parallel_tool_calls = true` を指定すると、同一ターン内の複数ツール呼び出しが並列実行されます。MCP Tasks はクライアントの capability 広告に厳密に連動するため、MCP Tasks のポーリングに未対応な Codex は自動的に同期呼び出しのまま安全に動作します（`antigravity_batch` 利用時は既定の 2 時間予算に合わせて `tool_timeout_sec = 7260` を設定してください）。
  - 同一リポジトリに対するコード変更の並列化には、各タスクを Git worktree で分離する `antigravity_batch` を優先してください。
- **MCP Tasks 拡張 (`io.modelcontextprotocol/tasks`, revision `2026-07-28`)**: 既定で有効（`AGY_MCP_TASKS=auto`、`AGY_MCP_TASKS=off` で無効化）。リクエスト単位のクライアント capability 広告（`_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]`）で厳密にゲートされるため、対応クライアント（Claude Code v2.1.319+ や SDK クライアント）はタスクハンドル（`resultType: "task"`）を受け取って `tasks/get` / `tasks/cancel` を利用でき、非対応クライアント（OpenAI Codex など）はそのまま同期応答を受け取ります。
- **15 分のターン上限 (`timeout_seconds`)**: `timeout_seconds` は既定値・最大値ともに `900`（10〜900 秒、15 分）です。`cli` トランスポートでは `agy` 自身が `--print-timeout` によりターンを終了し 60 秒後にブリッジが強制終了します。`acp` トランスポートでは上限到達時に `session/cancel` を送信し、猶予時間内に終了しない場合のみ強制終了します。これは高速なフィードバックサイクルを保ち、長時間タスクを再開可能なターンに分割するためです。上限に達したターンは `status: "TIMEOUT"` とともに `resumable: true`、`conversation_id`、`partial_response`、`verified_outputs`、`workspace_changes`、`terminated_tasks`、`turn_seconds` を返すため、`antigravity_continue` で続きを実行してください。なお、`agy` が返す `duration_seconds` は会話の累積時間であり、`turn_seconds` が当該ターンの所要時間です。
- **短縮された応答 (`response_outline` と `resource_link`)**: 応答文字数は `AGY_MCP_MAX_OUTPUT_CHARS`（既定 40000、推奨 16000）で制限されます。短縮された場合は全文を `response_artifact.path` に保存し、見出しと行範囲の対応を示す `response_outline` および `resource_link` を添えて返します。
- **`BUSY` への対処**: `queue_timeout_seconds`（0〜900）を指定するか、待機・直列化して呼び出し、リトライストームを避けてください。
- **`TIMEOUT`・`CONVERSATION_NOT_FOUND`・空応答 (`EMPTY_RESPONSE`) への対処**: `TIMEOUT`（`resumable: true`）時は報告された `partial_response`、`verified_outputs`、`workspace_changes`、`terminated_tasks` を基に `antigravity_continue` で継続します。`CONVERSATION_NOT_FOUND` 時は存在しない `conversation_id` を再利用せず、新しい `antigravity_run` を開始してください。`EMPTY_RESPONSE` 時は再試行前に `workspace_changes`（`git status`）を確認してください。`AGY_MCP_TRANSPORT=acp` で agy が `max_tokens` または `max_turn_requests` によりターンを打ち切った場合は、`resumable: true` 付きの `ERROR` が返るため、`TIMEOUT` と同様に継続します。
- **`PERMISSION_DENIED` およびエラーへの対処**: `denied_commands` と `workspace_changes` を確認し、許可された代替手段を明示して継続するか、具体的なブロッカーをユーザーに報告します。

## 前提条件

- Node.js 22 以上（CI は Linux / macOS 上の Node 22・24・26 Active LTS で検証）
- pnpm 12 以上（このリポジトリは `pnpm@12.25.1` を固定）
- `agy` が PATH にある、または `AGY_MCP_BIN` で実行ファイルを指定済み
- Antigravity が利用を許可しているワークスペース

公式ドキュメント参照先：

- [Antigravity 利用規約（Section 6）](https://antigravity.google/terms)
- [Antigravity CLI headless 公式ドキュメント](https://antigravity.google/docs/cli/headless/)
- [Antigravity ACP 公式ドキュメント](https://antigravity.google/docs/acp)
- [Claude Code MCP ドキュメント](https://code.claude.com/docs/en/mcp)
- [OpenAI Codex MCP 設定ドキュメント](https://developers.openai.com/codex/mcp/)
- [公式 TypeScript MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk)

## ソースから導入する

```bash
git clone https://github.com/Kaikei-e/agy-orch-mcp.git
cd agy-orch-mcp
pnpm install --frozen-lockfile
pnpm build
node dist/index.js --install-guard
pnpm run doctor
```

`node dist/index.js --install-guard`（または `agy-orch-mcp --install-guard`）は、`~/.gemini/config/hooks.json` に環境変数ゲート付きのコマンドガードフックを追加します（削除は `--uninstall-guard`）。`pnpm run doctor` はモデルターンを開始せずに、ワークスペース、CLI フラグ、`agy acp --help` による ACP 利用可否、ガードフックの状態、`~/.gemini/antigravity-cli/settings.json` のパーミッション監査（`high` / `medium` / `low`）、および会話履歴整理（`agy conversations clean` / `compact`）の案内を確認します。

認証後の動作確認用スモークテスト（任意）：

```bash
pnpm run probe
```

probe は返された会話に対して `run` と `continue` を実行します。実際の Antigravity クォータを消費し会話を作成するため、意図的に CI から除外されています。

## MCP クライアントを接続する

サーバーをビルドした後、クライアントから起動できるように設定します。

> [!IMPORTANT]
> **クライアントセッションの再起動**: MCP 設定を変更した後は、必ず Codex CLI / IDE や Claude Code のセッションを再起動してください。既存の設定ファイルを編集する場合は、他の設定を上書きしないようテーブルを注意深くマージしてください。

### Claude Code (`.mcp.json`)

プロジェクトルートの `.mcp.json` に設定を追加します：

```json
{
  "mcpServers": {
    "antigravity": {
      "command": "node",
      "args": ["/absolute/path/to/agy-orch-mcp/dist/index.js"],
      "env": {
        "AGY_MCP_DEFAULT_WORKSPACE": "/absolute/path/to/workspace",
        "AGY_MCP_ALLOWED_ROOT": "/absolute/path/to",
        "AGY_MCP_MAX_CONCURRENT": "8",
        "AGY_MCP_MAX_OUTPUT_CHARS": "16000"
      }
    }
  }
}
```

_推奨_: `AGY_MCP_MAX_OUTPUT_CHARS="16000"` を指定すると、ツールの応答文字数がコンパクトに抑えられ、ホスト側のコンテキスト消費を節約できます。常駐 ACP ワーカープールを有効化する場合は、`env` に `"AGY_MCP_TRANSPORT": "acp"`（および必要に応じて `"AGY_MCP_ACP_IDLE_TIMEOUT_SEC": "300"`）を追加してください。

### OpenAI Codex CLI / IDE (`config.toml`)

`~/.codex/config.toml`（グローバル）または `.codex/config.toml`（信頼済みプロジェクト）に設定を追加します：

```toml
[mcp_servers.antigravity]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/agy-orch-mcp/dist/index.js"]
startup_timeout_sec = 20
tool_timeout_sec = 3660
supports_parallel_tool_calls = true

[mcp_servers.antigravity.env]
AGY_MCP_DEFAULT_WORKSPACE = "/absolute/path/to/workspace"
AGY_MCP_ALLOWED_ROOT = "/absolute/path/to"
AGY_MCP_MAX_CONCURRENT = "8"
# オプトインの常駐 ACP トランスポート（既定 "cli"）:
# AGY_MCP_TRANSPORT = "acp"
# AGY_MCP_ACP_IDLE_TIMEOUT_SEC = "300"
# ホストのコンテキスト節約のためコンパクトな出力上限（16000文字）を推奨:
AGY_MCP_MAX_OUTPUT_CHARS = "16000"
# antigravity_models で取得したモデル slug の既定値（任意）:
# AGY_MCP_DEFAULT_MODEL = "a-slug-returned-by-antigravity_models"
# agy が PATH に通っていない場合のみ指定:
AGY_MCP_BIN = "/absolute/path/to/agy"
```

Codex CLI のコマンドによる登録：

```bash
codex mcp add antigravity \
  --env "AGY_MCP_DEFAULT_WORKSPACE=/absolute/path/to/workspace" \
  --env "AGY_MCP_ALLOWED_ROOT=/absolute/path/to" \
  --env "AGY_MCP_MAX_CONCURRENT=8" \
  --env "AGY_MCP_MAX_OUTPUT_CHARS=16000" \
  -- "/absolute/path/to/node" "/absolute/path/to/agy-orch-mcp/dist/index.js"
```

登録後、`config.toml` に `startup_timeout_sec = 20`、`tool_timeout_sec = 3660`（`antigravity_batch` を利用する場合は既定の 2 時間予算に合わせて `7260`）、および `supports_parallel_tool_calls = true` を追加してください。

### 個人用クライアント設定の Git 除外

個人環境に依存した MCP 設定ファイルを Git にコミットしないでください。対象リポジトリの `.gitignore` に明示ルールを追加します：

```gitignore
# Personal MCP client settings
.mcp.json
.codex/
.claude/settings.local.json
```

除外設定の確認：

```bash
git check-ignore -v .mcp.json .codex/config.toml .claude/settings.local.json
git status --short
```

## 再利用可能なプロジェクトテンプレート

他のリポジトリに agy-first 体制を導入する際は、同梱のテンプレートをご活用ください：

- [examples/AGENTS.md](examples/AGENTS.md): プロジェクト共通の agy-first 運用方針
- [examples/CLAUDE.md](examples/CLAUDE.md): `@AGENTS.md` を取り込む Claude Code 設定テンプレート

既存プロジェクトに導入する際は、既存の指示やビルドコマンドを上書きするのではなく、既存の `AGENTS.md` や `CLAUDE.md` にルールを**マージ**してください。

## 設定一覧

| 変数名                          | 既定値                                                | 説明                                                                                                    |
| ------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `AGY_MCP_BIN`                   | `agy`                                                 | CLI 実行ファイル名、または絶対パス・相対パス。                                                          |
| `AGY_MCP_DEFAULT_WORKSPACE`     | サーバー実行時ディレクトリ                            | 既定のワークスペース。                                                                                  |
| `AGY_MCP_ALLOWED_ROOT`          | 未設定                                                | 選択可能なワークスペースを制限する正規化ルートディレクトリ。                                            |
| `AGY_MCP_DEFAULT_MODEL`         | `gemini-helium-high`                                  | 既定モデル slug。優先順位: 個別引数 `model` > `AGY_MCP_DEFAULT_MODEL` > `gemini-helium-high`。          |
| `AGY_MCP_SUBAGENT_MODEL`        | `gemini-4-hydrogen-high`                              | サブエージェント / Swarm ワーカー用モデル slug（`--install-guard` のフックで適用）。                    |
| `AGY_MCP_FAST_MODEL`            | `AGY_MCP_SUBAGENT_MODEL`（`gemini-4-hydrogen-high`）  | バッチタスクで `worker.tier: "fast"` が指定された際のモデル slug。                                      |
| `AGY_MCP_REASONING_MODEL`       | `gemini-4-neon-xhigh`                                 | `worker.tier: "reasoning"` または修復エスカレーション時のモデル slug。                                  |
| `AGY_MCP_TRANSPORT`             | `cli`                                                 | 実行トランスポート: `cli`（`agy -p`）または `acp`（オプトイン常駐 `agy acp --stdio` プール）。          |
| `AGY_MCP_ACP_IDLE_TIMEOUT_SEC`  | `300`                                                 | プールされた ACP セッションおよびワーカープロセスのアイドル回収時間（秒、`10`〜`3600`）。               |
| `AGY_MCP_ENABLE_BATCH`          | `false`                                               | `true` で `antigravity_batch` ツールを公開（surface=batch 時は自動で true）。                           |
| `AGY_MCP_ENABLE_FETCH`          | `false`                                               | `true` で `antigravity_fetch` ツールを公開（surface=batch 時は自動で true）。                           |
| `AGY_MCP_TOOL_SURFACE`          | `all`                                                 | 公開ツールプロファイル: `all`（既定）、`compat`、または `batch`（batch/fetch のみ公開）。               |
| `AGY_MCP_MAX_CONCURRENT`        | `8`                                                   | 同時実行できる `agy` ターン / CLI プロセス数の上限（1〜32）。                                           |
| `AGY_MCP_MAX_OUTPUT_CHARS`      | `40000`                                               | MCP 結果の最大文字数（1024〜1000000、ホスト負荷軽減のため 16000 を推奨）。                              |
| `AGY_MCP_CONTEXT_ROTATE_TOKENS` | `2000000`                                             | 会話ごとの累積 `total_tokens` がこの値に達すると `context.rotate_recommended` を返す（1〜1000000000）。 |
| `AGY_MCP_MAX_BUFFER_BYTES`      | `8388608`                                             | プロセスごとの stdout バッファ上限バイト数（1024〜67108864）。                                          |
| `AGY_MCP_ALLOW_FULL_AUTONOMY`   | `false`                                               | `true` に設定すると `autonomy: "full"` の呼び出しを許可。                                               |
| `AGY_MCP_GUARD`                 | `on`                                                  | コマンドガード（`on` または `off`）。`on` 時は `AGY_ORCH_MCP_GUARD=1` を設定しガード状態を確認。        |
| `AGY_MCP_ENV_ISOLATION`         | `full`                                                | 会話単位の環境分離モード（`full`、`install`、`off`）。                                                  |
| `AGY_MCP_ENV_ROOT`              | `<XDG_STATE_HOME または ~/.local/state>/agy-orch/env` | 会話単位の分離環境のルートディレクトリ（起動時および 1 時間ごとに古いものを削除）。                     |
| `AGY_MCP_CACHE_ROOT`            | `<dirname(AGY_MCP_ENV_ROOT)>/cache`                   | `full` モードで Go / npm / pnpm / bun / pip / uv のキャッシュを共有するルートディレクトリ。             |
| `AGY_MCP_ENV_TTL_HOURS`         | `24`                                                  | 会話単位の分離環境を削除するまでの非アクティブ保持時間（時間単位、`1`〜`720`）。                        |
| `AGY_MCP_TASKS`                 | `auto`                                                | MCP Tasks 拡張（`io.modelcontextprotocol/tasks`, revision `2026-07-28`）: `auto`（既定）または `off`。  |
| `AGY_MCP_STORAGE_DIR`           | 未設定                                                | artifact store およびテレメトリの保存先（エイリアス: `AGY_ORCH_STORAGE_DIR`、既定は XDG state パス）。  |

## 開発

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm format:check
```

Issue や PR を作成する前に [CONTRIBUTING.md](CONTRIBUTING.md) および [SECURITY.md](SECURITY.md) をご確認ください。本プロジェクトは [Apache License 2.0](LICENSE) の下で公開されています。
