# agy-orch-mcp

[日本語](README.ja.md) · [設計ドキュメント (Japanese Design Doc)](docs/design.ja.md) · [Apache-2.0](LICENSE)

`agy-orch-mcp` is a local [Model Context Protocol](https://modelcontextprotocol.io/) server that lets an MCP client delegate work to the Google Antigravity CLI (`agy`). It communicates over stdio, drives the unmodified `agy` binary through official interfaces (`agy -p` headless mode by default, or opt-in persistent `agy acp --stdio` workers), and returns CLI output as structured MCP content.

It is an independent open-source bridge designed for personal local workflows and open-source adaptation — it is not an official Google product and does not replace Antigravity's access controls, workspace trust, or account requirements. Under Google Antigravity's Dec 1, 2026 Terms of Service revision ([Section 6](https://antigravity.google/terms)), delegating to the unmodified `agy` binary through official interfaces (`agy -p` headless mode and `agy acp`) is explicitly permitted on valid accounts. Extracting or shimming OAuth tokens, proxying raw API endpoints for external agent loops, or sharing consumer entitlements remain prohibited; enforcement applies only to Antigravity access, not the broader Google account.

## Overview & The agy-first Model

For detailed architecture, design rationale, and operational planning, see [docs/design.ja.md](docs/design.ja.md) (in Japanese).

`agy-orch-mcp` enables an **agy-first** division of labor:

- **External Frontier Host**: Codex CLI/IDE or Claude Code acts as the orchestrator. The host focuses on task decomposition, structured prompt packet formulation, and final review of diffs and evidence. It avoids performing repository investigation, web search, or code editing directly.
- **Antigravity Execution Engine**: The local Antigravity CLI (`agy`) serves as the execution engine, handling repository research, web searches, code modification, testing, and self-correction loops.
- **No Recursive Delegation**: An Antigravity CLI session executing a delegated task must complete its work directly using native tools. It must not recursively call `agy-orch-mcp` or delegate work back to the host.
- **Delegation Guidance vs. Host Capabilities**: The server supplies MCP initialization instructions and tool descriptions that guide the client host to delegate execution tasks to Antigravity. These instructions express default workflow guidance; they do not and cannot forcibly disable or replace the host's other built-in tools.

## What it provides

| MCP tool               | Availability | Purpose                                                                                                                    |
| ---------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `antigravity_run`      | Default      | Starts a new Antigravity conversation and returns its result and, when supplied by the CLI, its `conversation_id`.         |
| `antigravity_continue` | Default      | Continues a conversation by its required `conversation_id`. Use it only for direct follow-ups; start new tasks with `run`. |
| `antigravity_models`   | Default      | Runs `agy models` and returns the CLI output. It does not start a model turn, but it may contact Antigravity.              |
| `antigravity_batch`    | Opt-in       | Executes a multi-task DAG with validation gates in isolated Git worktrees, producing an artifact-only `final.patch`.       |
| `antigravity_fetch`    | Opt-in       | Retrieves safe slices of artifacts (stdout, stderr, patches, digest, manifest, request, plan, events) by logical selector. |

`run` and `continue` accept a prompt, an absolute workspace, an optional `model` and `effort` (`low`, `medium`, `high`, `xhigh`, or `max`), a `mode` (`plan`, `accept-edits`, or `auto`), an `autonomy` level, a per-turn timeout (`timeout_seconds`, 10–900, default 900), an optional slot queue timeout (`queue_timeout_seconds`, 0–900, default 0), and a `return_mode` (`raw`, `digest`, or `structured`). Opt-in tools (`antigravity_batch` and `antigravity_fetch`) require `AGY_MCP_ENABLE_BATCH=true` and `AGY_MCP_ENABLE_FETCH=true` (or setting `AGY_MCP_TOOL_SURFACE=batch`).

### Model Selection & Precedence

Model selection resolves in the following order:

1. The explicit `model` argument provided in the MCP tool call (`antigravity_run` or `antigravity_continue`).
2. The server environment variable `AGY_MCP_DEFAULT_MODEL` (if set and non-empty).
3. The server built-in default model (`gemini-helium-high`).

Subagents and worker tiers resolve as follows:

- `AGY_MCP_SUBAGENT_MODEL` defaults to `gemini-4-hydrogen-high` (replacing the retired `gemini-4-argon-medium`). When the `--install-guard` hook is installed, `agy` sessions spawned by `agy-orch-mcp` receive `SessionStart` guidance and `PreToolUse` enforcement (`swarm` `action: "add"` defaults to `AGY_MCP_SUBAGENT_MODEL`, and `invoke_subagent` `Model: "inherit"` / omitted is rewritten to the matching subagent tier: `flash_lite` for `flash_lite` slugs, `flash` for `hydrogen`/`argon`/`flash` slugs, and `pro` otherwise).
- In `antigravity_batch`, `fast` tier workers default to `AGY_MCP_FAST_MODEL` (falling back to `AGY_MCP_SUBAGENT_MODEL`, default `gemini-4-hydrogen-high`) and `reasoning` tier workers (including escalated repairs) default to `AGY_MCP_REASONING_MODEL` (default `gemini-4-neon-xhigh`). Escalation is skipped when the reasoning tier would resolve to the same model as the fast tier.

Query available model slugs using `antigravity_models`, then cache or specify the desired slug.

### Transports (`AGY_MCP_TRANSPORT=cli|acp`)

The bridge supports two official `agy` transports:

- **`cli` (default)**: Spawns `agy -p --output-format stream-json` per turn.
- **`acp` (opt-in)**: Set `AGY_MCP_TRANSPORT=acp` to use a persistent [`agy acp --stdio`](https://antigravity.google/docs/acp) worker pool implemented with a zero-dependency NDJSON JSON-RPC 2.0 client (idle timeout controlled by `AGY_MCP_ACP_IDLE_TIMEOUT_SEC`, default `300`, range `10`–`3600`).
  - Reuses persistent language-server workers and warm sessions across `antigravity_run`, `antigravity_continue`, and `antigravity_batch`, eliminating per-turn cold boot.
  - **Per-workspace workers**: `agy acp` treats its process working directory as an extra workspace root and loads that directory's `.agents/hooks.json`, rules, skills, `AGENTS.md`, and `GEMINI.md` into every session. Each worker therefore starts in the requested workspace and serves only that workspace, so a repository's harness applies to its own turns and never leaks into another workspace or a batch worktree. Idle workers beyond `AGY_MCP_MAX_CONCURRENT` are retired least recently used first.
  - **Automatic fallback to `-p` CLI transport**: Because `agy acp` does not expose `--json-schema`, `--disable-slash-commands`, or `--settings`, turns requesting `return_mode: "structured"`, prompts starting with `/`, or non-`full` turns when the guard hook is not installed (or `AGY_MCP_GUARD=off` with high-risk allow rules) automatically fall back to the `-p` CLI transport.
  - **Parity & safety controls**: Enforces the 15-minute turn cap (`timeout_seconds`) via `session/cancel` (with a hard-kill grace window, returning `status: "TIMEOUT"` and `resumable: true`), isolates `safe`, `sandbox` (`--sandbox`), and `full` (`--dangerously-skip-permissions`) into separate worker pools, sets `AGY_ORCH_MCP_GUARD=1` (honored by `~/.gemini/config/hooks.json`), applies fail-closed `session/request_permission` handling (ACP workers run with `AGY_ORCH_MCP_PERMISSION_BROKER=acp`, so the guard hook leaves grant-dependent commands to the bridge; `safe` approves only shell commands whose every `&&`/`||`/`;`/`|` segment matches `permissions.allow` in `~/.gemini/antigravity-cli/settings.json` and no deny rule, with no redirection or command substitution; everything else is rejected/cancelled for `safe`, `sandbox`, `mode: "plan"`, and remote-mutating commands, replying `-32601` to unknown agent requests so subagents never stall), fails fast with `OUTPUT_LIMIT` on oversized NDJSON frames, classifies `-32002` / `-32603` session lookup errors as `CONVERSATION_NOT_FOUND`, and detects `⚠ agent executor error:` chunks so silent `end_turn` failures are classified as `ERROR`. Install the guard hook (`agy-orch-mcp --install-guard`) so non-`full` turns stay on the persistent ACP pool.

### Safety, Workspace Boundaries, and Bridge Status Classification

The default request settings are `mode: "plan"` and `autonomy: "safe"`.

- `safe` inherits workspace trust and permissions configured in `agy`. It is **not** a read-only guarantee.
- Output returned by the worker is untrusted; hosts should verify execution using the machine-extracted `verified_outputs` ledger and `git diff` rather than commands quoted in the model's prose response.
- `mode` (`plan`, `accept-edits`, or `auto`, default `plan`) signals intended agent behavior (`auto` requests `agy`'s sandboxed auto-execution mode when an OS sandbox is available). `mode` is an intent signal and **not** a standalone operating system security boundary.
- `autonomy` governs permission handling:
  - `safe` (default): Inherits workspace trust and permissions configured in `agy`, plus the bridge's fixed deny rules and command guard.
  - `sandbox`: Adds the CLI's terminal sandbox restrictions (`--sandbox`). Note that `agy` v1.5.10+ blocks `~/.config` (`XDG_CONFIG_HOME`), `~/.git-credentials`, `~/.docker`, `~/.kube`, and `~/_netrc` inside the terminal sandbox by default (standard Git/Go/npm/Python configs remain readable).
  - `full`: Passes `--dangerously-skip-permissions` to the CLI. Rejected unless `AGY_MCP_ALLOW_FULL_AUTONOMY=true` is set in the server environment.
- `AGY_MCP_ALLOWED_ROOT`, when set, permits only canonical workspaces beneath that root. This restricts **workspace selection only**; it does **not** sandbox a child process's filesystem or network access.
- **Command Guard (`--install-guard`), Subagent Model Hook & Fixed Deny Rules**:
  - Running `agy-orch-mcp --install-guard` adds one environment-gated lifecycle hook named `agy-orch-mcp-guard` (`SessionStart` + `PreToolUse` for `run_command`, `swarm`, and `invoke_subagent`) to `~/.gemini/config/hooks.json` (preserving any other hooks and writing a timestamped `.bak` backup); `agy-orch-mcp --uninstall-guard` removes it.
  - The hook evaluates `run_command` tool calls only when the bridge sets `AGY_ORCH_MCP_GUARD=1`, and injects/enforces `AGY_MCP_SUBAGENT_MODEL` (`AGY_ORCH_MCP_SUBAGENT_MODEL`) on `SessionStart`, `swarm`, and `invoke_subagent` only for bridge-spawned sessions, so interactive or non-bridge `agy` sessions are unaffected. The guard uses only `"deny"` and `"deny_unless_prior_grant"` (never `"ask"`, which headless `agy` auto-approves), and emits empty output to abstain when bridge env vars are unset.
  - When active, the guard returns `"deny"` for remote-changing `git`/`gh` operations (`git push`, mutating `gh pr`/`issue`/`repo`/`release`/`workflow`/`run`/`secret`/`variable`/`label` subcommands, and `gh api` without an explicit `GET` method, including via `sh -c`, `xargs`, `env`, or `timeout`/`nohup`/`nice` wrappers) and for unquoted redirection or command substitution (`>`, `<`, `$(`, backticks) with an actionable reason the worker can act on. For everything else, it returns `"deny_unless_prior_grant"` (with targeted rewrite hints for path-qualified binaries, Go templates `{{`, unquoted parentheses, and env prefixes) so a command missing from `permissions.allow` reports a tool error to the worker instead of aborting the headless turn.
  - In `safe` and `sandbox` modes on the `cli` transport, the bridge also always passes fixed deny rules (`command(git push)` and mutating `command(gh ...)`) via `--settings`, which `agy` merges with the user's allow list.
  - `agy-orch-mcp --doctor` reports the guard hook status (`installed`, `missing`, or `outdated`), probes `agy acp --help` availability, audits `~/.gemini/antigravity-cli/settings.json` for permission risks (`high`, `medium`, `low`), and reminds operators to run `agy conversations clean` / `compact` periodically (since `agy` v1.5.15 stopped auto-pruning >500 saved conversations). Disable guarding on the server with `AGY_MCP_GUARD=off`.
- **Per-Conversation Environment Isolation (`AGY_MCP_ENV_ISOLATION`)**:
  - Controlled by `AGY_MCP_ENV_ISOLATION=full` (default) | `install` | `off` under `AGY_MCP_ENV_ROOT` (default `<XDG_STATE_HOME or ~/.local/state>/agy-orch/env`) and `AGY_MCP_CACHE_ROOT` (default `<dirname(AGY_MCP_ENV_ROOT)>/cache`, i.e. `<XDG_STATE_HOME or ~/.local/state>/agy-orch/cache`). Each conversation gets its own directory (`<AGY_MCP_ENV_ROOT>/<conversation_id>`), which is reused on `antigravity_continue` and has its `mtime` refreshed on turn start and completion. Unused `pending-*` directories from runs that fail, cancel, or finish without a `conversation_id` are removed immediately; leftover `pending-*` directories older than 1 hour and inactive conversation directories older than `AGY_MCP_ENV_TTL_HOURS` (default `24`, range `1`–`720`) are garbage-collected at server startup and hourly thereafter.
  - **Sandbox compatibility**: Under `autonomy: "sandbox"` or `mode: "auto"`, if `AGY_MCP_ENV_ROOT` or `AGY_MCP_CACHE_ROOT` lies outside `os.tmpdir()` (`/tmp`) and the workspace, isolated environments and caches are automatically redirected to a secure per-user `0o700` temp directory under `os.tmpdir()` (verified against symlinks and foreign ownership) and pruned alongside `AGY_MCP_ENV_ROOT` at startup and hourly.
  - `install` (and `full`) sets `GOBIN`, `npm_config_prefix`, `BUN_INSTALL`, `PNPM_HOME`, `CARGO_INSTALL_ROOT`, `PYTHONUSERBASE`, `CHOKIDAR_USEPOLLING=1`, and `WATCHPACK_POLLING=true` (so file watchers use polling), and prepends the isolated `bin` directories to `PATH`.
  - `full` additionally isolates `GOPATH` and `CARGO_HOME` per conversation, and points pure caches at shared bridge-wide subdirectories under `AGY_MCP_CACHE_ROOT`: `GOCACHE` (`go-build`), `GOMODCACHE` (`go-mod`), `npm_config_cache` (`npm`), `npm_config_store_dir` (`pnpm-store`), `BUN_INSTALL_CACHE_DIR` (`bun`), `PIP_CACHE_DIR` (`pip`), and `UV_CACHE_DIR` (`uv`). Note that the Go build cache trims entries unused for several days by itself, whereas the other shared caches (`go-mod`, `npm`, `pnpm-store`, `bun`, `pip`, `uv`) are never pruned by the bridge and retain every version ever fetched. To clear them manually, remove subdirectories under `AGY_MCP_CACHE_ROOT` (for the read-only Go module cache, run `GOMODCACHE=<AGY_MCP_CACHE_ROOT>/go-mod go clean -modcache` or restore write permission with `chmod -R u+w` before removing).
  - Trade-offs: `full` mode isolates `CARGO_HOME` per conversation, which re-downloads Rust crates and skips `~/.cargo/config.toml`. Set `AGY_MCP_ENV_ISOLATION=install` when user Cargo configuration is required.
- **Evidence, Preflight Warnings & Bridge Status Classification**:
  - **Machine-Extracted Command Ledger (`verified_outputs`)**: The bridge extracts every command step from the `agy` JSON stream (or ACP `tool_call`/`tool_call_update` notifications) into `verified_outputs` (`step_index`, `command`, `status` `completed` | `failed` | `denied` | `background` | `running`, `exit_code`, `output_tail`, `error`, `full_output_path`, `background_task_id`, `duration_seconds`). Hosts should trust `verified_outputs` over commands quoted in `response`.
  - **Structured Handoff (`return_mode: "structured"`)**: Passes `--json-schema` (`src/handoff-schema.ts`: `summary`, `changes`, `verification`, `facts`, `side_effects`, `blockers`) and returns the parsed object in `handoff` (or `handoff_error` on invalid JSON) alongside `response` (automatically uses the `-p` CLI transport when `AGY_MCP_TRANSPORT=acp`).
  - **Preflight Warnings (`preflight_warnings`)**: Before starting a non-`full` turn, the bridge checks command candidates in the prompt against `permissions.allow`, `permissions.deny`, and fixed deny rules, returning `preflight_warnings` for commands that headless `agy` would deny, plus a warning when the guard hook is not installed. New conversations also report workspace harness files that `agy` skips without an error: `.agents/rules/*.md` without a valid `trigger` frontmatter (`always_on`, `model_decision` with `description`, `glob` with `globs`, or `manual`) and `.agents/hooks.json` files that are not a JSON object. `--doctor` runs the same audit on `AGY_MCP_DEFAULT_WORKSPACE`.
  - **`CONVERSATION_NOT_FOUND`**: Classified when `agy -p` (v1.5.20+) exits non-zero with a missing-conversation stderr diagnostic or when `agy acp` returns JSON-RPC `-32002` / `-32603` for a missing session. Start a fresh `antigravity_run` instead of continuing the missing `conversation_id`.
  - **`PERMISSION_DENIED` & `denied_commands`**: When `agy` records `denied_actions` (or ACP rejects a permission request), the bridge classifies the result as `status: "PERMISSION_DENIED"`, merges denied commands from the stream/ACP ledger and conversation transcript into `denied_commands` (including denials that only appear as the last tool call in the transcript), and attaches `partial_response` and `workspace_changes`.
  - **Context Rotation (`context`)**: Every run/continue result carries `context` (turns and cumulative `total_tokens`). Past `AGY_MCP_CONTEXT_ROTATE_TOKENS`, `context.rotate_recommended` is `true` and the host should start a new `antigravity_run` with a compact handoff.
  - **`EMPTY_RESPONSE`**: When `agy` reports `SUCCESS` with an empty response string, the bridge classifies the result as `status: "EMPTY_RESPONSE"` with `partial_response` and `workspace_changes` so the caller can inspect side effects before retrying.

### Structured Task Packets

When delegating tasks to `antigravity_run`, provide a concise task packet scoped to a `<= 15`-minute resumable turn. Because the guard hook returns actionable hints on shell constructs, prompts no longer need long lists of forbidden shell characters—just keep the "one simple command per call" rule:

```json
{
  "prompt": "GOAL: Implement JWT authentication middleware.\nSCOPE: Edit only src/auth.ts and test/auth.test.ts. Do not touch config files.\nCONSTRAINTS: Follow TypeScript strict conventions. Run one simple command per call (`pnpm test`).\nHANDOFF: Summarize changes, external URLs/facts, and any blockers.",
  "workspace": "/absolute/path/to/workspace",
  "mode": "accept-edits",
  "autonomy": "safe",
  "timeout_seconds": 900,
  "return_mode": "structured"
}
```

For web research, keep the worker on `search_web`. Headless `agy` has no page-reading tool, and the packet should rule out fetching pages with `curl`, `wget` or other shell commands. Ask the worker to set `search_web`'s `domain` argument to the primary source (official docs, the project's repository, the standard or vendor site), to count a fact only when the result cites that domain, and to report each fact with its query, domain and citation:

```json
{
  "prompt": "GOAL: Find which Node.js majors are in Active LTS and Maintenance LTS, with end-of-life dates.\nMETHOD: Use only search_web, with domain set to the primary source (nodejs.org, github.com). Count a fact only when the result cites that domain; confirm anything cited to other sites the same way. Do not fetch pages with curl, wget or other shell commands.\nHANDOFF: Each fact with its query, domain and citation, plus facts left unconfirmed.",
  "workspace": "/absolute/path/to/workspace",
  "mode": "plan",
  "autonomy": "safe"
}
```

## Batch Orchestration (`antigravity_batch` & `antigravity_fetch`)

When opted in via `AGY_MCP_ENABLE_BATCH=true` and `AGY_MCP_ENABLE_FETCH=true` (or `AGY_MCP_TOOL_SURFACE=batch`), the server provides advanced multi-task DAG batch orchestration:

- **Isolated Worktrees & Artifact-Only Delivery**: Each task worker runs in an isolated Git worktree branched from the base revision. Validated patches are integrated in deterministic topological order and saved as an artifact (`final.patch`). The host working tree is **never directly modified**.
- **Clean Workspace Requirement**: `workspace.dirty_policy` is `"reject"` and requires a clean working repository (commit or stash uncommitted changes before invoking batch).
- **Ownership vs. Reference Scope**: `task.owns` specifies the exact file paths/globs the worker has permission to edit (`owns ⊆ scope.include` and `owns ∩ scope.exclude = ∅`). `scope.include` defines broader read/reference visibility.
- **Gate Command Execution**: `gate.command` requires an explicit argv array (`string[]`), never raw shell strings, preventing shell injection or unmonitored subshell expansion.
- **Containment Model**: Worktree isolation, static path validation, and argv execution provide defense-in-depth application boundaries; they do **not** constitute an operating-system-level sandbox.
- **Bounded Retries, Deadlines & Clamping**: Batches enforce execution limits (up to 50 worker calls, 16 parallel tasks, 7,200,000ms / 2h wall time). Requested budget values exceeding server limits are automatically clamped and reported in `budget_adjustments` rather than rejected. Bounded execution loops are tracked by `budget.max_worker_calls`, `max_repair_attempts`, and `wall_time_ms`. A gate can set its own repair count with `on_fail.repair_attempts`, up to `budget.max_repair_attempts` when given and otherwise up to the server limit. Per-turn worker timeouts are capped at `900,000` ms (15 minutes); when a worker turn hits the cap, the scheduler automatically resumes it in the same worktree and conversation with a bridge-written resume prompt, counted against `max_worker_calls`. Batch workers queue for free slots rather than failing immediately on `BUSY` (and classify residual `BUSY` responses as `TRANSIENT_INFRA` for same-tier retry), and share the persistent ACP worker pool when `AGY_MCP_TRANSPORT=acp`. Effort-suffixed model slugs (such as `gemini-4-neon-xhigh` or `gemini-4-hydrogen-high`) are resolved without passing a conflicting `--effort` flag. Periodic progress notifications (heartbeat) are emitted when a `progressToken` is supplied.
- **Token Budget, Preflight Capacity & Dynamic Digest**: Output is summarized within `return.max_tokens` (default 1400) using deterministic progressive shedding accounting for the entire MCP envelope. Upfront preflight validation rejects impossible budgets before worker or worktree creation, preserving `CAPACITY_EXCEEDED` and recovery pointers. (Phase 6 semantic compression is optional and not implemented; real-world 20+20 host rollout benchmarks were not run).
- **Safe Artifact Fetching & Raw Capture Fidelity**: `antigravity_fetch` retrieves full or sliced outputs using logical selectors (`task:<id>:stdout`, `task:<id>:stderr`, `task:<id>:patch`, `gate:<id>:stdout`, `gate:<id>:stderr`, `manifest`, `digest`, `request`, `plan`, `events`) or artifact IDs with cursor pagination (pass `range.next_byte_offset` of a truncated slice as `byte_offset`). Physical CLI stream-json stdout and stderr are faithfully preserved in batch task artifacts for post-run recovery, while internal raw stdout is strictly omitted from legacy MCP tool outputs. Raw filesystem paths are rejected.
- **Minimal Tool Surface (`AGY_MCP_TOOL_SURFACE=batch`)**: Suppresses legacy `antigravity_run`, `antigravity_continue`, and `antigravity_models` tools, publishing only `antigravity_batch` and `antigravity_fetch` to conserve host context tokens.
- **Client Configuration Examples**: For batch profiles, consult [examples/codex-batch.toml](examples/codex-batch.toml) and [examples/claude-code-batch.mcp.json](examples/claude-code-batch.mcp.json).

## Parallel Calls, Timeouts, and Bounded Recovery

The server runs up to eight `agy` commands concurrently by default (`AGY_MCP_MAX_CONCURRENT`).

- All commands, including `antigravity_models`, count toward the concurrency limit. When all slots are in use, calls return `BUSY` immediately by default (`queue_timeout_seconds: 0`), or wait in a FIFO queue for up to `queue_timeout_seconds` (`0`–`900`) while emitting queue position progress notifications (`Queued for an agy slot (position N)`) and reporting `queue_wait_seconds` in the result.
- Independent tasks with different explicit `conversation_id` values or new runs can execute in parallel.
- Concurrent requests using the same explicit conversation ID serialize: a simultaneous request for the same conversation ID immediately returns `BUSY`.
- Conversation locks and limits apply within one server process. Workspace files, credentials, and CLI state remain shared.
- All MCP tools (`antigravity_run`, `antigravity_continue`, `antigravity_models`, `antigravity_batch`, and `antigravity_fetch`) advertise `annotations.readOnlyHint: true` and `annotations.destructiveHint: false` so MCP host schedulers can dispatch multiple tool calls in a single turn concurrently:
  - **Claude Code** maps `annotations.readOnlyHint: true` directly to its internal `isConcurrencySafe()` check, executing simultaneous `antigravity_run` or distinct-ID `antigravity_continue` calls in a single assistant message in parallel (relay subagents are unnecessary; rebuild `dist` with `pnpm build` after upgrading so the running server advertises the annotation). Claude Code v2.1.319+ natively supports `io.modelcontextprotocol/tasks`, automatically backgrounding task-augmented calls via `tasks/get` (control with `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND=1` to block foreground until completion, or `CLAUDE_CODE_DISABLE_MCP_TASKS=1` to disable MCP Tasks). For synchronous MCP calls, Claude Code moves calls running longer than 2 minutes to the background automatically (`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`, default `120000`, `0` disables).
  - **OpenAI Codex CLI / IDE** dispatches multiple MCP tool calls in a single turn concurrently when `[mcp_servers.<name>]` sets `supports_parallel_tool_calls = true`. Because MCP Tasks are strictly gated on client capability advertisement, Codex stays on synchronous calls automatically (as Codex lacks native MCP Tasks polling); configure `tool_timeout_sec` accordingly (`7260` for `antigravity_batch` to cover the 2h default budget).
  - For parallel code modifications across the same repository, prefer `antigravity_batch`, which parallelizes inside a single call and isolates each task in its own Git worktree.
- **MCP Tasks Extension (`io.modelcontextprotocol/tasks`, revision `2026-07-28`)**: Enabled by default (`AGY_MCP_TASKS=auto`; set `AGY_MCP_TASKS=off` to disable). Strictly gated on per-request client capability advertisement (`_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]`), so clients advertising it (such as Claude Code v2.1.319+ and SDK clients) receive a task handle (`resultType: "task"`) and poll `tasks/get` (or cancel via `tasks/cancel`), while clients without Tasks support (such as OpenAI Codex) stay on synchronous responses.
- **15-Minute Turn Cap (`timeout_seconds`)**: `timeout_seconds` defaults to `900` and accepts integers from `10` through `900` (15 minutes). Under the `cli` transport, `agy` ends the turn itself via `--print-timeout <N>s` and the bridge hard-kills the process tree 60 seconds later; under `acp`, the bridge sends `session/cancel` at the cap with a hard-kill grace window. Capping turns at 15 minutes enforces fast feedback cycles and splits long tasks into resumable turns. A cut-off turn returns `status: "TIMEOUT"` with `resumable: true`, `conversation_id`, `partial_response`, `verified_outputs`, `workspace_changes`, `terminated_tasks`, and `turn_seconds`; continue the task with `antigravity_continue`. Note that `duration_seconds` from `agy` is cumulative per conversation, whereas `turn_seconds` measures this turn.
- **Shortened Responses (`response_outline` & `resource_link`)**: Returned tool responses are capped by `AGY_MCP_MAX_OUTPUT_CHARS` (default `40000`; `16000` recommended for host context efficiency). When a response is shortened, the full text is saved to `response_artifact.path`, accompanied by `response_outline` (Markdown heading levels and `start_line`–`end_line` ranges) and a `resource_link` content item (`file://` URI to `response.txt`) so the host can read only the sections it needs.
- **Handling `BUSY`**: Use `queue_timeout_seconds` (up to `900`) or wait/serialize calls rather than triggering rapid retry storms.
- **Handling `TIMEOUT`, `CONVERSATION_NOT_FOUND`, and `EMPTY_RESPONSE`**: On `TIMEOUT` with `resumable: true`, inspect `partial_response`, `verified_outputs`, `workspace_changes`, and `terminated_tasks` and continue with `antigravity_continue`. On `CONVERSATION_NOT_FOUND`, start a fresh `antigravity_run` instead of continuing the missing `conversation_id`. On `EMPTY_RESPONSE`, inspect `workspace_changes` (`git status`) before retrying. Under `AGY_MCP_TRANSPORT=acp`, a turn that agy stops at `max_tokens` or `max_turn_requests` returns `ERROR` with `resumable: true`; continue it like a `TIMEOUT`.
- **Handling `PERMISSION_DENIED` and Errors**: Review `denied_commands` and `workspace_changes`, then either continue with a named permitted alternative or report the concrete blocker to the user rather than silently shifting execution back to the host.

## Requirements

- Node.js 22 or newer (CI tests Node 22, 24, and 26 Active LTS on Linux and macOS)
- pnpm 12 or newer (the repository pins `pnpm@12.25.1`)
- An installed, authenticated Antigravity CLI available as `agy`, or an executable path supplied through `AGY_MCP_BIN`
- A workspace that Antigravity is allowed to use

Official documentation references:

- [Antigravity Terms of Service (Section 6)](https://antigravity.google/terms)
- [Antigravity CLI Headless Documentation](https://antigravity.google/docs/cli/headless/)
- [Antigravity ACP Documentation](https://antigravity.google/docs/acp)
- [Claude Code MCP Documentation](https://code.claude.com/docs/en/mcp)
- [OpenAI Codex MCP Configuration Documentation](https://developers.openai.com/codex/mcp/)
- [Official TypeScript MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk)

## Install from Source

```bash
git clone https://github.com/Kaikei-e/agy-orch-mcp.git
cd agy-orch-mcp
pnpm install --frozen-lockfile
pnpm build
node dist/index.js --install-guard
pnpm run doctor
```

`node dist/index.js --install-guard` (or `agy-orch-mcp --install-guard`) installs the env-gated `PreToolUse` command guard hook in `~/.gemini/config/hooks.json` (use `--uninstall-guard` to remove it). `pnpm run doctor` checks the configured workspace, verifies required `agy` CLI flags, probes `agy acp --help` availability, reports the guard hook status, runs a permissions audit on `~/.gemini/antigravity-cli/settings.json`, and prints conversation hygiene guidance (`agy conversations clean` / `compact`) without initiating a model turn.

For an optional live smoke test after authenticating `agy`:

```bash
pnpm run probe
```

The probe invokes `run` and then `continue` on the returned conversation. It consumes live Antigravity quota and creates conversations; it is deliberately excluded from CI.

## Connect an MCP Client

Build the server, then configure your client to launch the compiled entry point.

> [!IMPORTANT]
> **Restart the client session**: Always restart your Codex CLI/IDE or Claude Code session after modifying MCP configuration files. When editing existing configuration files, merge server tables carefully to preserve existing settings.

### Claude Code (`.mcp.json`)

For Claude Code, add a stdio server entry to `.mcp.json` in your project root:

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

_Tip_: Setting `AGY_MCP_MAX_OUTPUT_CHARS="16000"` keeps returned tool output compact, preserving the host model's context window. To opt into the persistent ACP worker pool, add `"AGY_MCP_TRANSPORT": "acp"` (and optionally `"AGY_MCP_ACP_IDLE_TIMEOUT_SEC": "300"`) inside `env`.

### OpenAI Codex CLI / IDE (`config.toml`)

For Codex CLI or Codex IDE, add the stdio server to `~/.codex/config.toml` (global) or `.codex/config.toml` (trusted projects):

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
# Optional persistent ACP transport (default "cli"):
# AGY_MCP_TRANSPORT = "acp"
# AGY_MCP_ACP_IDLE_TIMEOUT_SEC = "300"
# Recommended compact output limit to protect host context:
# AGY_MCP_MAX_OUTPUT_CHARS = "16000"
# Optional default model slug discovered via `antigravity_models`:
# AGY_MCP_DEFAULT_MODEL = "a-slug-returned-by-antigravity_models"
# Remove this entry when `agy` is available in Codex's PATH:
AGY_MCP_BIN = "/absolute/path/to/agy"
```

Codex CLI registration can also be performed via:

```bash
codex mcp add antigravity \
  --env "AGY_MCP_DEFAULT_WORKSPACE=/absolute/path/to/workspace" \
  --env "AGY_MCP_ALLOWED_ROOT=/absolute/path/to" \
  --env "AGY_MCP_MAX_CONCURRENT=8" \
  --env "AGY_MCP_MAX_OUTPUT_CHARS=16000" \
  -- "/absolute/path/to/node" "/absolute/path/to/agy-orch-mcp/dist/index.js"
```

Remember to add `startup_timeout_sec = 20`, `tool_timeout_sec = 3660` (or `7260` when running `antigravity_batch`, matching the 2-hour default `maxWallTimeMs`), and `supports_parallel_tool_calls = true` to the resulting entry in `config.toml`.

### Personal Client Settings & Git Hygiene

Do not commit machine-specific MCP configuration files to Git. Ensure your repository `.gitignore` includes:

```gitignore
# Personal MCP client settings
.mcp.json
.codex/
.claude/settings.local.json
```

Verify exclusions using:

```bash
git check-ignore -v .mcp.json .codex/config.toml .claude/settings.local.json
git status --short
```

## Reusable Project Templates

To establish agy-first policies in downstream projects, copy the provided templates:

- [examples/AGENTS.md](examples/AGENTS.md): Project-agnostic agy-first delegation rules.
- [examples/CLAUDE.md](examples/CLAUDE.md): Claude Code configuration importing `@AGENTS.md`.

When introducing these templates to an existing project, **merge** the rules into the existing `AGENTS.md` or `CLAUDE.md` rather than overwriting project-specific instructions, build commands, or domain guidelines.

## Configuration Reference

| Variable                        | Default                                             | Meaning                                                                                                         |
| ------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `AGY_MCP_BIN`                   | `agy`                                               | CLI executable name, or an absolute or relative path to the executable.                                         |
| `AGY_MCP_DEFAULT_WORKSPACE`     | server current directory                            | Default workspace directory.                                                                                    |
| `AGY_MCP_ALLOWED_ROOT`          | unset                                               | Optional canonical root restricting permitted workspaces.                                                       |
| `AGY_MCP_DEFAULT_MODEL`         | `gemini-helium-high`                                | Default model slug. Precedence: per-call `model` > `AGY_MCP_DEFAULT_MODEL` > `gemini-helium-high`.              |
| `AGY_MCP_SUBAGENT_MODEL`        | `gemini-4-hydrogen-high`                            | Subagent / swarm worker model slug enforced via `--install-guard` (`SessionStart` + `PreToolUse`).              |
| `AGY_MCP_FAST_MODEL`            | `AGY_MCP_SUBAGENT_MODEL` (`gemini-4-hydrogen-high`) | Fast-tier model slug for batch tasks requesting `worker.tier: "fast"`.                                          |
| `AGY_MCP_REASONING_MODEL`       | `gemini-4-neon-xhigh`                               | Reasoning-tier model slug for `worker.tier: "reasoning"` or escalated repairs.                                  |
| `AGY_MCP_TRANSPORT`             | `cli`                                               | Execution transport: `cli` (`agy -p`) or `acp` (opt-in persistent `agy acp --stdio` pool).                      |
| `AGY_MCP_ACP_IDLE_TIMEOUT_SEC`  | `300`                                               | Idle eviction timeout in seconds for pooled ACP sessions and worker processes (`10`–`3600`).                    |
| `AGY_MCP_ENABLE_BATCH`          | `false`                                             | Set to `true` to publish the `antigravity_batch` tool (automatically true if surface=batch)                     |
| `AGY_MCP_ENABLE_FETCH`          | `false`                                             | Set to `true` to publish the `antigravity_fetch` tool (automatically true if surface=batch)                     |
| `AGY_MCP_TOOL_SURFACE`          | `all`                                               | Tool surface filter: `all` (default), `compat`, or `batch` (publishes only batch/fetch).                        |
| `AGY_MCP_MAX_CONCURRENT`        | `8`                                                 | Maximum simultaneous `agy` turns / CLI processes (1–32).                                                        |
| `AGY_MCP_MAX_OUTPUT_CHARS`      | `40000`                                             | Maximum characters in MCP tool response representation (1024–1000000; 16000 recommended).                       |
| `AGY_MCP_CONTEXT_ROTATE_TOKENS` | `2000000`                                           | Cumulative `total_tokens` per conversation after which results set `context.rotate_recommended` (1–1000000000). |
| `AGY_MCP_MAX_BUFFER_BYTES`      | `8388608`                                           | Maximum captured CLI stdout buffer per process before termination (1024–67108864).                              |
| `AGY_MCP_ALLOW_FULL_AUTONOMY`   | `false`                                             | Set to `true` to permit requests with `autonomy: "full"`.                                                       |
| `AGY_MCP_GUARD`                 | `on`                                                | Command guard (`on` or `off`). Sets `AGY_ORCH_MCP_GUARD=1` and checks `--install-guard` status when `on`.       |
| `AGY_MCP_ENV_ISOLATION`         | `full`                                              | Per-conversation environment isolation mode (`full`, `install`, or `off`).                                      |
| `AGY_MCP_ENV_ROOT`              | `<XDG_STATE_HOME or ~/.local/state>/agy-orch/env`   | Root directory for per-conversation isolated environments (pruned at startup and hourly).                       |
| `AGY_MCP_CACHE_ROOT`            | `<dirname(AGY_MCP_ENV_ROOT)>/cache`                 | Shared cache directory used in `full` mode for Go, npm, pnpm, bun, pip, and uv caches.                          |
| `AGY_MCP_ENV_TTL_HOURS`         | `24`                                                | Inactivity TTL in hours before per-conversation env directories are pruned (`1`–`720`).                         |
| `AGY_MCP_TASKS`                 | `auto`                                              | MCP Tasks extension (`io.modelcontextprotocol/tasks`, revision `2026-07-28`): `auto` (default) or `off`.        |
| `AGY_MCP_STORAGE_DIR`           | unset                                               | Optional directory for artifact store and telemetry (alias: `AGY_ORCH_STORAGE_DIR`; defaults to XDG state dir). |

## Development

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm format:check
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) before filing issues or pull requests. Released under the [Apache License 2.0](LICENSE).
