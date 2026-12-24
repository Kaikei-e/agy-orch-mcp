# Implementation Status & Handoff — Phase 0–5 Integration & Dec 2026 Modernization

> Updated: 2026-12-02
> Status: Phase 0–5 batch/runtime/fetch/telemetry stack plus Dec 2026 modernization (persistent opt-in `agy acp --stdio` transport, `agy` v1.5.21 alignment, updated Gemini 4 model ladder, sandbox-compatible env isolation, and scheduler/worker/retention fixes) are **COMPLETE**. All **340 / 340** automated tests pass cleanly.

---

## 1. Verification & Test Metrics

- **Static analysis, build & formatting**:
  - `pnpm check`: Passed (clean `tsc --noEmit`, zero errors).
  - `pnpm build`: Passed (clean compilation of all modules into `dist/`).
  - `pnpm format:check`: Passed (`prettier@^3.10.1`).
  - `git diff --check`: Passed (zero trailing whitespace or conflict markers).
- **CI matrix & toolchain (`.github/workflows/ci.yml`, `package.json`)**:
  - `ubuntu-latest` and `macos-latest` across **Node 22, 24, and 26 Active LTS**.
  - Pinned `pnpm@12.25.1`, `@types/node@^26.6.11`, `prettier@^3.10.1`, `@modelcontextprotocol/server@^2.4.0`, `zod@^4.6.7`, `typescript@^7.0.2`.
- **Full test suite (`pnpm test` / `node --test test/*.test.mjs`)**:
  - Total tests: **340 / 340 passed**, 0 failed, 0 cancelled, 0 skipped across 35 test suites (`test/*.test.mjs`).
  - Key test coverage areas:
    - Persistent ACP transport (`test/acp.test.mjs` with `test/fixtures/fake-agy-acp.mjs`): protocol parsing, zero-dep client lifecycle, isolated `safe`/`sandbox`/`full` worker pools, warm session reuse, mode/model/effort re-application, automatic `-p` fallback for `structured` and `/` prompts, `session/cancel` timeout handling, fail-closed `session/request_permission`, `-32002`/`-32603` -> `CONVERSATION_NOT_FOUND`, and `⚠ agent executor error:` detection.
    - Core bridge, CLI v1.5.21 flags & MCP facade (`test/core.test.mjs`, `test/config.test.mjs`, `test/process.test.mjs`, `test/mcp.test.mjs`, `test/result.test.mjs`, `test/stream.test.mjs`, `test/transcript.test.mjs`, `test/policy.test.mjs`, `test/preflight.test.mjs`, `test/tasks.test.mjs`).
    - Guard hook, doctor & env isolation (`test/guard.test.mjs`, `test/cli-guard-doctor.test.mjs`, `test/settings-audit.test.mjs`, `test/isolation.test.mjs`): `resolveSubagentTier` (`hydrogen`/`argon`/`flash` -> `"flash"`), `--doctor` ACP probe & conversation hygiene note, sandbox `0o700` temp redirection (`sandboxSafeRoots` + `pruneSandboxEnvRoot`), and shared `AGY_MCP_CACHE_ROOT` GC.
    - Batch DAG scheduler, workers, gates, worktrees, artifacts & retention (`test/scheduler.test.mjs`, `test/runtime-budget-and-repair.test.mjs`, `test/workers.test.mjs`, `test/batch-auto-resume.test.mjs`, `test/batch.test.mjs`, `test/workspace.test.mjs`, `test/gates.test.mjs`, `test/dag.test.mjs`, `test/digest.test.mjs`, `test/fetch.test.mjs`, `test/artifacts.test.mjs`, `test/artifacts-safety.test.mjs`, `test/retention.test.mjs`, `test/redaction.test.mjs`, `test/mcp_batch.test.mjs`, `test/mcp_fetch.test.mjs`, `test/foundation-safety.test.mjs`, `test/foundation-regressions.test.mjs`): includes `Scheduler` configured routing for initial and repair tasks, `AntigravityWorker` FIFO `queueTimeoutMs` + `BUSY` -> `TRANSIENT_INFRA`, and permanent `trash/` deletion/orphan sweeping.
    - Host telemetry adapters & baseline scripts (`test/host-adapters.test.mjs`, `test/baseline.test.mjs`).

---

## 2. Architecture & Design Decisions

1. **Artifact-Only `final.patch`**:
   - `antigravity_batch` never writes changes directly to the host working tree.
   - Tasks execute within isolated Git worktrees. Validated changes are integrated into an integration worktree and published exclusively as an artifact (`final.patch`), leaving the working directory untouched.
2. **Clean Git Workspace Requirement**:
   - `workspace.dirty_policy` is `"reject"`. The target workspace must have no uncommitted changes; dirty trees fail preflight with an actionable error.
   - The previously proposed `"snapshot"` policy was removed from the schema and domain models.
3. **Ownership vs. Reference Scope**:
   - `task.owns` defines the strictly exclusive file patterns a worker is permitted to modify (`owns ⊆ scope.include` and `owns ∩ scope.exclude = ∅`). Trailing-slash directories (e.g. `dir/`) are normalized to `dir/**`.
   - `scope.include` defines the broader read/reference visibility granted to the task.
4. **No OS Sandbox Boundary Claim**:
   - Process containment relies on application-level Git worktrees, static path validations, and command allowlists. It provides defense-in-depth orchestration hygiene, **not** an OS-level security or virtualization boundary. `mode` (`plan` | `accept-edits` | `auto`, default `plan`) is an intent signal (`auto` requests `agy`'s sandboxed auto-execution mode when an OS sandbox is available), not a standalone OS boundary.
5. **Gate Command Specifications**:
   - `gate.command` requires an explicit argv array (`string[]`), never an unparsed shell command string, preventing shell injection and unmonitored subshells.
   - `GateRunner.runGate` supports typed `signal?: AbortSignal` (6th argument) and terminates process groups promptly upon cancellation without false-passed gates.
6. **Bounded Recovery, Model Routing, Budgets & 15-Minute Resumable Turn Cap**:
   - Individual `antigravity_run` / `antigravity_continue` turns are capped at 15 minutes (`timeout_seconds` default and max `900`). Under `cli`, `agy` ends the turn itself via `--print-timeout <N>s` and the bridge hard-kills the process tree 60 seconds later; under `acp`, the bridge sends `session/cancel` with a hard-kill grace window. A cut-off turn returns `status: "TIMEOUT"` with `resumable: true`, `conversation_id`, `partial_response`, `verified_outputs`, `workspace_changes`, `terminated_tasks`, and `turn_seconds` (`duration_seconds` from `agy` is cumulative per conversation; `turn_seconds` is this turn).
   - Built-in model ladder: `AGY_MCP_DEFAULT_MODEL` defaults to `gemini-helium-high` (Gemini Helium High; base CLI id `gemini-helium`), `AGY_MCP_SUBAGENT_MODEL` / `AGY_MCP_FAST_MODEL` default to `gemini-4-hydrogen-high` (replacing retired `gemini-4-argon-medium`), and `AGY_MCP_REASONING_MODEL` defaults to `gemini-4-neon-xhigh` (replacing `gemini-4-carbon-high`). `effort` accepts `low | medium | high | xhigh | max`, and effort-suffixed model slugs (e.g. `gemini-helium-high`, `gemini-4-neon-xhigh`, `gemini-4-hydrogen-high`) are resolved without passing a conflicting `--effort` flag.
   - Batch execution loops are bounded by `budget.max_worker_calls` (default task count + 2, server limit 50), `max_repair_attempts` per gate (default 1, server limit 3, overridable per gate with `on_fail.repair_attempts`), and a strict `wall_time_ms` deadline (default 7,200,000ms / 2h). Per-turn batch worker timeout is capped at `900,000` ms (15 min); timed-out worker turns resume automatically in the same worktree and conversation with a bridge-written resume prompt, counted against `max_worker_calls`. `Scheduler` uses configured `this.routing` for both initial tasks and escalated repair tasks; `AntigravityWorker` passes bounded `queueTimeoutMs` to wait for free slots instead of failing immediately on `BUSY` and classifies residual `BUSY` as `TRANSIENT_INFRA`; and batch workers reuse the shared `AcpPool` when `AGY_MCP_TRANSPORT=acp`. Over-limit budget values are automatically clamped and reported via `budget_adjustments`. Long batches emit progress heartbeats when a `progressToken` is supplied.
7. **Safe Fetch Pointers, Storage & Retention**:
   - `antigravity_fetch` retrieves structured slices of prior run artifacts using logical selectors (`task:<id>:stdout`, `task:<id>:stderr`, `task:<id>:patch`, `gate:<id>:stdout`, `gate:<id>:stderr`, `manifest`, `digest`, `request`, `plan`, `events`) or internal artifact IDs with cursor-based pagination (`byte_offset`, continued from `range.next_byte_offset`). Raw filesystem paths are never accepted.
   - Storage directory is configurable via `AGY_MCP_STORAGE_DIR` (retaining `AGY_ORCH_STORAGE_DIR` as an alias), with whitespace trimming in `ArtifactStore`. `enforceRetentionAndRecovery` permanently deletes expired runs moved to `trash/` (`rmSync`) and sweeps orphaned `trash/` entries left behind by prior crashes.
   - When a legacy run/continue response exceeds `AGY_MCP_MAX_OUTPUT_CHARS`, the full text is saved to `response_artifact.path` and accompanied by `response_outline` (Markdown heading levels and `start_line`–`end_line` ranges) and a `resource_link` content item (`file://` URI to `response.txt`).
8. **Preflight Token Budget Capacity & Envelope Trimming**:
   - Upfront preflight capacity validation rejects impossible `max_tokens` before any worker spawn, store initialization, or worktree creation.
   - Deterministic trimmer accounts for the entire MCP `CallToolResult` envelope (`content` + `structuredContent` + `isError`) using `estimateTokenCount`.
   - `CAPACITY_EXCEEDED` errors preserve the `run_id` and `recovery_pointer`.
9. **Opt-In Surface, Parallelism, Queueing & MCP Tasks**:
   - Legacy tools (`antigravity_run`, `antigravity_continue`, `antigravity_models`) remain default; batch and fetch features are opt-in via `AGY_MCP_ENABLE_BATCH=true` and `AGY_MCP_ENABLE_FETCH=true` (or `AGY_MCP_TOOL_SURFACE=batch`).
   - Tools advertise `readOnlyHint: true` and `destructiveHint: false` so Claude Code runs multiple calls in one message in parallel without relay subagents and Codex dispatches parallel calls when `supports_parallel_tool_calls = true`.
   - `queue_timeout_seconds` (`0`–`900`) waits in a FIFO queue with position progress notifications (`queue_wait_seconds` in result) instead of returning `BUSY`.
   - MCP Tasks extension (`io.modelcontextprotocol/tasks`, revision `2026-07-28`) is enabled by default (`AGY_MCP_TASKS=auto`; `AGY_MCP_TASKS=off` disables) and strictly gated on per-request client capability advertisement. Claude Code v2.1.319+ natively supports MCP Tasks (`tasks/get` background polling, controlled via `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`, `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND=1`, and `CLAUDE_CODE_DISABLE_MCP_TASKS=1`), while OpenAI Codex automatically stays on synchronous calls (`tool_timeout_sec = 7260` in `examples/codex-batch.toml` to cover the 2-hour batch wall-time budget).
10. **Machine-Extracted Evidence, Structured Handoffs & Status Classification**:
    - `StreamLedger` (CLI) and `AcpLedger` (ACP) extract `verified_outputs` (`command`, `status` `completed` | `failed` | `denied` | `background` | `running`, `exit_code`, `output_tail`, `error`, `full_output_path`, `background_task_id`, `duration_seconds`) so hosts can verify command execution without trusting model prose. `denied_commands` merges stream/ACP and transcript denials, including denials that only appear as the last tool call in `PLANNER_RESPONSE`.
    - `CONVERSATION_NOT_FOUND` is classified uniformly across `agy -p` (v1.5.20+ non-zero stderr) and `agy acp` (JSON-RPC `-32002` / `-32603`).
    - `return_mode: "structured"` passes `--json-schema` (`src/handoff-schema.ts`) and returns a parsed `handoff` object alongside `response` (automatically falling back to `-p` CLI transport when `AGY_MCP_TRANSPORT=acp`).
    - `WorkerExecutionResult` preserves physical raw CLI stdout and stderr for batch artifact logging, while `toToolResult` strictly omits `rawStdout` from legacy MCP tool outputs.
11. **Command Guard, Subagent Model Hook, Preflight Warnings & Sandbox-Compatible Environment Isolation**:
    - `agy-orch-mcp --install-guard` installs an env-gated (`AGY_ORCH_MCP_GUARD=1` / `AGY_ORCH_MCP_SUBAGENT_MODEL`) lifecycle hook (`agy-orch-mcp-guard`: `SessionStart` + `PreToolUse` for `run_command`, `swarm`, `invoke_subagent`) in `~/.gemini/config/hooks.json` (`--uninstall-guard` removes it; `AGY_MCP_GUARD=off` disables command guarding). It denies remote-changing `git`/`gh` commands (including via `sh -c`, `xargs`, `env` wrappers) and unquoted redirection/command substitution with actionable reasons, returns `deny_unless_prior_grant` for other commands (never `"ask"`, which headless `agy` auto-approves; empty output abstains when unset), and enforces `AGY_MCP_SUBAGENT_MODEL` (default `gemini-4-hydrogen-high`, with `resolveSubagentTier` mapping `flash_lite` -> `"flash_lite"`, `hydrogen`/`argon`/`flash` -> `"flash"`, others -> `"pro"`) on `SessionStart`, `swarm` (`action: "add"`), and `invoke_subagent`. Fixed deny rules are also passed via `--settings` on `cli`. `--doctor` reports guard status, probes `agy acp --help` availability, runs a permissions audit (`high`/`medium`/`low`), and reminds operators to run `agy conversations clean` / `compact` (since `agy` v1.5.15 stopped auto-pruning >500 conversations).
    - `AGY_MCP_ENV_ISOLATION=full` (default) | `install` | `off` isolates per-conversation environments under `AGY_MCP_ENV_ROOT` (`<XDG_STATE_HOME or ~/.local/state>/agy-orch/env`) and shares pure caches under `AGY_MCP_CACHE_ROOT` (`<dirname(AGY_MCP_ENV_ROOT)>/cache`), pruned at startup and hourly (`AGY_MCP_ENV_TTL_HOURS`, default `24`), with polling enabled for file watchers (`CHOKIDAR_USEPOLLING=1`, `WATCHPACK_POLLING=true`). Under `autonomy: "sandbox"` or `mode: "auto"`, roots outside `os.tmpdir()` and the workspace automatically redirect to a secure per-user `0o700` temp directory under `os.tmpdir()` (verified against symlinks and foreign ownership) and are pruned via `pruneSandboxEnvRoot` alongside `pruneEnvRoots`.
12. **Persistent Opt-In ACP Transport (`AGY_MCP_TRANSPORT=cli|acp`) & ToS Alignment**:
    - `AGY_MCP_TRANSPORT=acp` (default `cli`; idle timeout `AGY_MCP_ACP_IDLE_TIMEOUT_SEC`, default `300`, range `10`–`3600`) enables a persistent `agy acp --stdio` worker pool (`src/acp/protocol.ts`, `client.ts`, `pool.ts`, `ledger.ts`, `run-acp.ts`) built on a zero-dependency NDJSON JSON-RPC 2.0 client.
    - Eliminates per-turn cold boot across `antigravity_run`, `antigravity_continue`, and `antigravity_batch`; automatically falls back to `-p` for `return_mode: "structured"` or `/` prompts; isolates `safe`, `sandbox` (`--sandbox`), and `full` (`--dangerously-skip-permissions`) worker pools; enforces `AGY_ORCH_MCP_GUARD=1` and fail-closed `session/request_permission` handling (plus `-32601` replies to unknown agent requests); re-applies `mode`/`model`/`effort` after `session/new` and `session/resume`; and detects `⚠ agent executor error:` chunks to avoid silent `end_turn` failures.
    - Aligns with Google Antigravity's Dec 1, 2026 Terms of Service revision (Section 6, `https://antigravity.google/terms`), which explicitly permits delegating to the unmodified `agy` binary through official interfaces (`agy -p` and `agy acp`) on valid accounts.

---

## 3. Explicit Notes on Unimplemented & Open Items

1. **Phase 6 Semantic Compressor**:
   - Marked as **OPTIONAL** in the design draft and is **NOT IMPLEMENTED**. Progressive deterministic shedding in `src/digest/deterministic.ts` provides complete token budget containment without LLM-based summary compression.
2. **Phase 7 Operational Milestone (20+20 Real Host Traces)**:
   - Live telemetry collection of 20 Codex and 20 Claude Code production rollout runs is **NOT RUN**. Synthetic fixtures (`_synthetic: true`) validate parser mechanics, but real-world operational benchmarks have not been executed.
