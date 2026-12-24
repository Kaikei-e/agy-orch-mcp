# agy-orch-mcp verification map

This directory is the maintained source for verifying what an MCP client or a person at a terminal sees from agy-orch-mcp. Read this index, then follow the file for your feature.

## Baseline preconditions

- Commands run from the repository root with `V=.claude/skills/verify-agy-orch-mcp/scripts/verify.mjs`.
- `$V launch --run demo` printed `ready`, and `$V doctor --run demo` passes every check. Replace `demo` with your run id.
- The workspace holds `README.md` and `src/index.js` in one commit.
- The run's HOME has no guard hook. A feature file that needs one installs it.

## Driving conventions

- Copy commands exactly, including prompts. The fixtures choose their behavior from the exact prompt text.
- Use each `--as` name once per run.
- Keep steps that depend on each other in one `drive`. Each `drive` starts a new server.
- Leave the workspace clean. A batch refuses a dirty one.

## Proof and skip reporting

- Cite the evidence directory and the worker (`cli`, `batch` or `live`) with every claim.
- A feature file lists the entry points for its feature. Drive each one that your change can affect. A proof for one entry point does not cover another.
- If you could not drive a path, report the command you tried and the precondition that failed.

## Feature entry contract

Each file has an H1, one paragraph, and exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with verify.mjs`, `Gotchas`. The driving section starts with `Preconditions:` and pairs each action with an exact command and an observable result.

## Features

- [Delegate a turn](./delegate-turn.md) covers tool discovery, models, run, continue, structured handoff and large responses.
- [Recover from a failed turn](./failure-recovery.md) covers timeouts, denials, empty responses, missing conversations, rejected input, and busy slots.
- [Run a batch](./batch.md) covers the task DAG, gates, the final patch, artifact fetch and batch rejections.
- [Set up and diagnose](./setup-cli.md) covers the version, `--doctor`, and installing, removing and querying the guard hook.
- [ACP transport](./acp-transport.md) covers the persistent worker and its fallbacks to `agy -p`.

## Not mapped yet

- The MCP tasks extension (`tasks/get`, `tasks/cancel`). The client in `verify.mjs` does not advertise it, so calls run inline.
- `return_mode: "digest"` and request cancellation.
- The host telemetry scripts in `scripts/`.
