---
name: verify-agy-orch-mcp
description: Drive the real agy-orch-mcp MCP server over stdio, plus its setup CLI, from an isolated build and capture evidence. Use to prove that a change to src/ works for an MCP client (antigravity_run, antigravity_continue, antigravity_models, antigravity_batch, antigravity_fetch, --doctor, --install-guard, ACP transport), to reproduce a reported bridge bug, or before claiming a fix is done. Does not spend Antigravity quota by default.
---

# Verify agy-orch-mcp

`agy-orch-mcp` is a stdio MCP server that starts the external `agy` CLI. Its users are MCP clients such as Claude Code and Codex, and people who run `--doctor` or `--install-guard`. This skill builds the checkout into a private directory and connects a real MCP client to that build. It replaces only `agy`, through the `AGY_MCP_BIN` setting.

Run every command from the repository root. Every step uses one script:

```bash
V=.claude/skills/verify-agy-orch-mcp/scripts/verify.mjs
$V --help
```

An agent's shell loses variables between calls, so set `V` again in each call.

## Never touch dist/

Do not run `pnpm build`, `pnpm test`, `pnpm run doctor` or `pnpm run probe` as part of this skill. They rewrite `dist/`. The developer's own MCP server and guard hook may be running from that directory. `launch` builds into a different one. If you need the test suite, tell the user that it rewrites `dist/`.

## Launch

```bash
$V launch --run demo
```

Pick your own run id, or omit `--run` to get a generated one. `launch` type-checks and compiles `src/` into `<root>/runs/<id>/app`. It creates empty HOME, state and temp directories, and a git workspace with one commit. The run is ready when `launch` prints `ready: run <id>`. `<root>` is `AGY_VERIFY_ROOT` when set, and otherwise `agy-orch-mcp-verify` in `$TMPDIR` or `/tmp`.

`launch` leaves no process running. Each `drive` starts its own server, sends its steps to that server, and stops it. The server keeps some state in memory, such as `context.turns`. Put steps that depend on that state in one `drive`.

If `launch` reports missing dependencies, run `pnpm install --frozen-lockfile` and launch again.

To drive several things at once, launch one run for each. Two drives at the same time in one run mix their `workers.jsonl` evidence. Launch a new run after every change to `src/`.

## Doctor

```bash
$V doctor --run demo
```

`doctor` changes nothing. It checks that the build starts, reports the version in `package.json`, and matches the current `src/`. It also checks that the workspace is clean and that no process from the run is left. Run it first when a result looks wrong.

This command checks the verification run. `agy-orch-mcp --doctor` is a product feature, and [features/setup-cli.md](features/setup-cli.md) covers it.

## Drive

Read [features/README.md](features/README.md), then follow the file for the feature you changed. This example sends three steps to one server:

```bash
$V drive --run demo --as smoke \
  '{"list":true}' \
  '{"tool":"antigravity_run","args":{"prompt":"first task"},"expect":{"status":"SUCCESS"}}' \
  '{"tool":"antigravity_continue","args":{"prompt":"follow up","conversation_id":"${1.conversation_id}"},"expect":{"context.turns":2}}'
```

- Single-quote each step so that `verify.mjs`, not the shell, expands `$WORKSPACE`, `$RUN` and `${1.conversation_id}`.
- `drive` rejects a step with a misspelled or unknown key before it starts the server, and exits 2.
- Step indexes start at 0 and count each member of a parallel array.
- `drive` records a step without `expect` but does not check it. A tool call that returns an error does not fail the drive, because the error may be the behavior you are verifying. Assert `status` or `isError`.
- Exit code 0 means every `expect` matched. Exit code 1 means a mismatch or a connection failure. Exit code 2 means wrong usage.

`cli` runs `agy-orch-mcp` with the arguments after `--`:

```bash
$V cli --run demo --as version -- --version
```

`hook` asks the installed guard hook about one command line. Install the guard hook first, as [features/setup-cli.md](features/setup-cli.md) shows.

### Choose the worker

| `--worker`      | `agy` is                                                          | Use for                                 |
| --------------- | ----------------------------------------------------------------- | --------------------------------------- |
| `cli` (default) | `test/fixtures/agy.mjs`, and `fake-agy-acp.mjs` for `agy acp`     | Turns, failures, concurrency, ACP       |
| `batch`         | `test/fixtures/batch/fake-agy.mjs`, which edits the file it owns  | `antigravity_batch`                     |
| `live`          | the installed `agy` with the user's real HOME, login and settings | Real CLI compatibility, only when asked |

The fixtures choose their behavior from the exact prompt text.

`cli --worker live -- --doctor` starts no model turn. `drive --worker live` with `antigravity_run`, `antigravity_continue` or `antigravity_batch` spends the user's quota and saves a conversation, so ask the user first. `cli` refuses to install or remove the guard hook with `--worker live`. Installing it would point the user's `hooks.json` at a build that `cleanup` deletes.

A fixture run proves how `agy-orch-mcp` handles the fixture's output. It does not prove that the installed `agy` still produces the same output. Say which worker you used.

## Evidence

`drive`, `cli` and `hook` write to `<root>/evidence/<run>/<name>/`, where `<name>` is the `--as` value. They refuse a name that already exists, so give a retry a new one.

| File                | Holds                                                             |
| ------------------- | ----------------------------------------------------------------- |
| `transcript.json`   | Every request, full result, progress message and `expect` outcome |
| `workers.jsonl`     | argv, cwd and pid of each `agy` process. Empty with `live`.       |
| `workspace.txt`     | `git status`, worktrees and log of the workspace after the drive  |
| `server-stderr.log` | Server diagnostics                                                |
| `transcript.txt`    | Command, stdout, stderr and exit code, for `cli` and `hook`       |

A proof must meet these standards:

- It goes through MCP stdio or the CLI. Importing the build and calling a function is a unit test.
- It shows the request and the resulting state. For a claim about how `agy` is called, cite `workers.jsonl` as well as the tool result.
- It checks side effects. A batch must leave the workspace unchanged. Installing the guard hook must change the run's `hooks.json`.
- It asserts the behavior you changed. If possible, also run the same drive on the old source and show that it fails.
- It replaces only `agy`. Do not stub anything inside the server.

Evidence contains local paths, and `live` evidence can contain the user's permission rules. Do not commit it. Read it before you paste any of it into a pull request.

## Cleanup

```bash
$V cleanup --run demo
```

`cleanup` kills the processes that this run recorded and that still run from its directory. It then deletes `runs/<id>` and keeps `<root>/evidence/<id>`. Run it after failed attempts too. A reboot can clear the default `<root>`, so copy any evidence you need to keep.
