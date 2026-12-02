# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Workspace harness audit (`src/harness-audit.ts`): new conversations report `.agents/rules/*.md` files that lack a valid `trigger` frontmatter and `.agents/hooks.json` files that are not a JSON object in `preflight_warnings`, since `agy` skips both without an error; `--doctor` runs the same audit on the default workspace.
- Opt-in persistent ACP transport (`AGY_MCP_TRANSPORT=cli|acp`, default `cli`; `AGY_MCP_ACP_IDLE_TIMEOUT_SEC` default `300`, range `10`–`3600`) backed by a zero-dependency NDJSON JSON-RPC 2.0 client (`src/acp/*`), reusing `agy acp --stdio` language-server workers and warm sessions across `antigravity_run`, `antigravity_continue`, and `antigravity_batch`. Automatically falls back to `-p` CLI transport for `return_mode: "structured"` (`--json-schema`) and prompts starting with `/` (`--disable-slash-commands`); enforces the 15-minute turn cap via `session/cancel` (`TIMEOUT` + `resumable: true`); isolates `safe`, `sandbox`, and `full` worker pools; applies `AGY_ORCH_MCP_GUARD=1` and fail-closed `session/request_permission` handling; classifies `-32002` / `-32603` as `CONVERSATION_NOT_FOUND`; detects `⚠ agent executor error:` chunks; and probes `agy acp --help` in `--doctor`.
- Expanded `mode` (`"plan" | "accept-edits" | "auto"`, default `"plan"`) and `effort` (`"low" | "medium" | "high" | "xhigh" | "max"`) support for `agy` v1.5.21+.
- `CONVERSATION_NOT_FOUND` status classification when `agy -p` (v1.5.20+) exits non-zero with a missing-conversation stderr diagnostic or when `agy acp` returns JSON-RPC `-32002` / `-32603`.
- Sandbox-compatible environment isolation: under `autonomy: "sandbox"` or `mode: "auto"`, isolated env/cache roots outside `os.tmpdir()` and the workspace automatically redirect to a secure per-user `0o700` temp directory under `os.tmpdir()` (verified against symlinks and foreign ownership) and are pruned alongside `AGY_MCP_ENV_ROOT` at startup and hourly (`pruneSandboxEnvRoot`).
- `AGY_MCP_STORAGE_DIR` environment variable for artifact store location (retaining `AGY_ORCH_STORAGE_DIR` as an alias).
- `--doctor` ACP transport availability probe and conversation hygiene reminder (`agy conversations clean` / `compact`, since `agy` v1.5.15 stopped auto-pruning >500 saved conversations).
- Node 26 Active LTS in the GitHub Actions CI matrix alongside Node 22 and Node 24 on Linux and macOS.
- Machine-extracted `verified_outputs` command ledger (`command`, `status` `completed`/`failed`/`denied`/`background`/`running`, `exit_code`, `output_tail`, `error`, `full_output_path`, `background_task_id`, `duration_seconds`) parsed from the `agy` JSON stream and ACP `tool_call`/`tool_call_update` notifications so hosts can verify command execution directly.
- `return_mode: "structured"` on `antigravity_run` and `antigravity_continue`, passing `--json-schema` (`src/handoff-schema.ts`) and returning the parsed `handoff` object (or `handoff_error`) alongside `response`.
- Shortened responses now include `response_outline` (Markdown heading levels and line ranges) in `structuredContent` and a `resource_link` content item (`file://` URI to `response.txt`) alongside `response_artifact`.
- Command guard hook installer (`agy-orch-mcp --install-guard` / `--uninstall-guard`) managing an env-gated lifecycle hook (`agy-orch-mcp-guard`, active only when `AGY_ORCH_MCP_GUARD=1` or `AGY_ORCH_MCP_SUBAGENT_MODEL` is set) in `~/.gemini/config/hooks.json` with timestamped backups, fixed deny rules via `--settings`, `AGY_MCP_GUARD=on|off`, and `--doctor` guard status plus a permissions audit (`high`/`medium`/`low`).
- `preflight_warnings` on non-`full` turns for commands named in the prompt that `permissions.allow` or deny rules would block, plus a warning when the guard hook is not installed.
- Per-conversation environment isolation (`AGY_MCP_ENV_ISOLATION=full|install|off`, default `full`; `AGY_MCP_ENV_ROOT`, default `<XDG_STATE_HOME or ~/.local/state>/agy-orch/env`; `AGY_MCP_CACHE_ROOT`, default `<dirname(AGY_MCP_ENV_ROOT)>/cache`) reused across `antigravity_continue`, pruned at startup and hourly, with file-watcher polling variables (`CHOKIDAR_USEPOLLING=1`, `WATCHPACK_POLLING=true`).
- FIFO slot queueing via `queue_timeout_seconds` (`0`–`900`, default `0`) with queue position progress notifications and `queue_wait_seconds` in the result instead of immediate `BUSY`.
- MCP Tasks extension (`io.modelcontextprotocol/tasks`, revision `2026-07-28`, `tasks/get`, `tasks/cancel`, controlled by `AGY_MCP_TASKS=auto|off`), strictly gated on per-request client capability advertisement so Claude Code v2.1.319+ and SDK clients receive async task handles while Codex stays on synchronous calls.
- Automatic in-worktree and in-conversation resume for `antigravity_batch` worker turns that hit the 15-minute (`900,000` ms) per-turn cap, using a bridge-written resume prompt and counting each resumed turn against `budget.max_worker_calls`.
- `PERMISSION_DENIED` results now include `denied_commands`, recovered from the agy stream/ACP ledger and conversation transcript, and guidance to continue with a named permitted alternative or extend `permissions.allow`.
- Run/continue results report per-conversation `context` usage and recommend a fresh `antigravity_run` once cumulative tokens exceed `AGY_MCP_CONTEXT_ROTATE_TOKENS` (default 2,000,000).
- Truncated responses are saved in full to the artifact store and referenced by `response_artifact`.
- MCP initialization instructions and tool descriptions providing default delegation guidance for client hosts.
- Configurable default model via `AGY_MCP_DEFAULT_MODEL`, with precedence (per-call `model` argument > `AGY_MCP_DEFAULT_MODEL` > built-in default `gemini-4-neon-high`).
- Bridge error classification converting CLI output with denied actions into `PERMISSION_DENIED` and empty success responses into `EMPTY_RESPONSE`.
- Operational documentation and templates for the **agy-first** delegation policy (`AGENTS.md`, `CLAUDE.md`, `examples/`).
- Documented compact output recommendation (`AGY_MCP_MAX_OUTPUT_CHARS=16000`), client restart instructions, and `--mode` intent semantics.
- Explicit `.gitignore` entries for machine-dependent personal MCP client configuration files (`.mcp.json`, `.codex/`, `.claude/settings.local.json`).
- Initial local MCP bridge for Antigravity CLI runs, conversation continuation, and model listing.
- OSS documentation, contribution guidance, security reporting guidance, a Claude Code configuration example, and continuous integration.
- Codex CLI and IDE stdio configuration guidance, including example TOML files and timeout settings for long-running tools.
- Configurable parallel CLI execution with `AGY_MCP_MAX_CONCURRENT` (default 8, range 1–32), per-call cancellation, and conversation-ID locks. Set the limit to 1 for the previous serial behavior.

### Changed

- Updated the built-in model defaults and tier ladder: `AGY_MCP_DEFAULT_MODEL` defaults to `gemini-4-neon-high`, `AGY_MCP_SUBAGENT_MODEL` and `AGY_MCP_FAST_MODEL` default to `gemini-4-hydrogen-high` (replacing the retired `gemini-4-argon-medium`), and `AGY_MCP_REASONING_MODEL` defaults to `gemini-4-neon-xhigh` (replacing `gemini-4-carbon-high`). Escalation is skipped when the reasoning tier resolves to the fast-tier model, and `--doctor` reports all configured model tiers.
- Upgraded repository tooling and dev dependencies to `pnpm@12.25.1`, `@types/node@^26.6.11`, and `prettier@^3.10.1`.
- Updated documentation and host examples for Google Antigravity's Dec 1, 2026 Terms of Service revision (Section 6), Claude Code v2.1.319+ native MCP Tasks support (`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`, `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND`, `CLAUDE_CODE_DISABLE_MCP_TASKS`), Codex synchronous capability-gated execution, and `examples/codex-batch.toml` (`tool_timeout_sec = 7260` matching the 2-hour `maxWallTimeMs` default budget).
- `AGY_MCP_ENV_ISOLATION=full` now points pure package and build caches (`GOCACHE`, `GOMODCACHE`, `npm_config_cache`, `npm_config_store_dir`, `BUN_INSTALL_CACHE_DIR`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`) at a shared bridge-wide `AGY_MCP_CACHE_ROOT` (default `<dirname(AGY_MCP_ENV_ROOT)>/cache`) instead of duplicating them per conversation, while keeping install targets, `GOPATH`, and `CARGO_HOME` per conversation.
- `runAgy` now removes unrenamed `pending-*` env directories in `finally` on failure/missing `conversation_id`, refreshes env directory `mtime` at turn start and completion, and `pruneEnvRoots` runs both at startup and hourly (`AGY_MCP_ENV_TTL_HOURS`, default `24`, range `1`–`720`) with a 1-hour `pending-*` TTL and atomic `.trash-*` rename-before-remove.
- Capped `antigravity_run` and `antigravity_continue` turns at 15 minutes (`timeout_seconds` default and max `900`, passed to `agy` as `--print-timeout` with a 60-second hard-kill grace period under `cli`, or enforced via `session/cancel` under `acp`) and `antigravity_batch` per-turn worker timeout at `900,000` ms. Cut-off turns return `status: "TIMEOUT"` with `resumable: true`, `conversation_id`, `partial_response`, `verified_outputs`, `workspace_changes`, `terminated_tasks`, and `turn_seconds` (alongside cumulative `duration_seconds`) for continuation via `antigravity_continue`.
- Renamed tool and repository to `agy-orch-mcp`.
- **Breaking:** `antigravity_continue` now requires `conversation_id`. Implicit latest-conversation continuation (`--continue`), which took exclusive access to the server and blocked every other call, has been removed.
- Tool descriptions, MCP `ToolAnnotations` (`readOnlyHint: true`, `destructiveHint: false`), and delegation guidance now enable direct parallel tool execution in both Claude Code (`isConcurrencySafe()`, making relay subagents unnecessary) and OpenAI Codex (`supports_parallel_tool_calls = true`), while routing independent tasks to new `antigravity_run` calls and parallel code changes to `antigravity_batch`.
- Raised default `AGY_MCP_MAX_CONCURRENT` (and default `maxParallelism` cap) from 4 to 8.
- Scoped `WorktreeManager` session directories by `runId` when `AGY_MCP_STORAGE_DIR` / `AGY_ORCH_STORAGE_DIR` is configured and serialized per-repository `git worktree` add/remove operations to prevent lock contention during parallel batch execution.
- Elevated `antigravity_batch` server default limits (`maxWallTimeMs = 7_200_000`, `maxWorkerCalls = 50`, `maxParallelism = min(16, AGY_MCP_MAX_CONCURRENT)`).
- Batch budget parameters exceeding server limits are now automatically clamped and surfaced in `budget_adjustments` rather than rejected.
- Structural validation errors in `antigravity_batch` (owns vs. scope containment, DAG cycles, task/gate limits) are now aggregated into a single descriptive message.
- Removed unsupported `"snapshot"` value from `dirty_policy`; only `"reject"` remains.
- Normalized directory patterns ending with a trailing slash (`dir/`) as equivalent to `dir/**` in ownership and scope validations.
- Batch tool text content now provides self-sufficient digests detailing run status, task failure classes and reasons, gate outcomes, budget adjustments, and artifact patch status.
- Added periodic progress heartbeat notifications for `antigravity_batch` when `progressToken` is present, preventing host idle disconnects on long-running batches.

### Fixed

- Isolated `full` environments point `GOPROXY` at the host module download cache (`file://$GOMODCACHE/cache/download`, then the original proxy), so sandboxed workers with no network can still build Go modules the host has already downloaded, without writing into the host cache.
- ACP workers now start in the requested workspace and are pooled per workspace. Previously every `agy acp` worker started in `AGY_MCP_DEFAULT_WORKSPACE`, which `agy` adds as a second workspace root, so that repository's `.agents/hooks.json`, rules, skills, `AGENTS.md`, and `GEMINI.md` applied to turns in other workspaces, and `antigravity_batch` worktrees ran the main checkout's hooks as well as their own. Idle workers beyond `AGY_MCP_MAX_CONCURRENT` are retired least recently used first.
- ACP `safe` turns no longer reject allow-listed commands. `agy acp` does not treat `command(<cmd>)` rules in `permissions.allow` as a prior grant, so the guard hook's `deny_unless_prior_grant` denied every build/test command (`go build`, `go test`, `uv sync`, `cargo build`, `cd <dir> && ...`) without asking, and the bridge rejected any `session/request_permission` under `safe`. ACP workers now get `AGY_ORCH_MCP_PERMISSION_BROKER=acp`, under which the guard hook abstains on `deny_unless_prior_grant` verdicts (hard `deny` verdicts for remote mutations and shell constructs still apply), and the bridge approves a `safe` request only when each `&&`/`||`/`;`/`|` segment matches `permissions.allow` and no deny rule (including the fixed `git push`/`gh` deny rules). `sandbox`, `mode: "plan"`, non-command requests, and remote-mutating commands are still rejected; the `cli` transport is unchanged.

- `resolveSubagentTier` now maps `hydrogen` (alongside `argon` and `flash`) to the `"flash"` subagent tier (`flash_lite` -> `"flash_lite"`, others -> `"pro"`).
- `AntigravityWorker` in `antigravity_batch` now passes `queueTimeoutMs` (bounded to the 15-minute turn cap) so batch workers wait in the FIFO slot queue instead of failing immediately with `BUSY`, and `classifyFailure` classifies `BUSY` / slot-busy errors as `TRANSIENT_INFRA` (retryable at the same tier without escalating).
- `Scheduler` now uses configured `this.routing` (`fastModel` / `reasoningModel`) for both initial tasks and escalated repair tasks instead of falling back to `DEFAULT_ROUTING` or omitting the resolved repair model.
- `enforceRetentionAndRecovery` now permanently deletes expired runs moved into `trash/` (`rmSync`) and sweeps orphaned `trash/` directories left behind by prior crashes rather than letting `trash/` accumulate indefinitely.
- `ArtifactStore` now trims whitespace when resolving custom `storageDir` and `XDG_STATE_HOME` paths.
- `denied_commands` extraction now covers command denials that only appear as the last `run_command` tool call in the transcript's final `PLANNER_RESPONSE` step.
- Fixed an `antigravity_batch` model routing bug where effort-suffixed model slugs (including `-xhigh` and `-max`) were combined with a conflicting `--effort` flag, causing batch tasks to fail.
