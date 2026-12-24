# Delegate a turn

An MCP client discovers the tools, starts an Antigravity turn in a workspace, reads a structured result, and continues the same conversation.

## Sub-features

- `turn-discover` lists three tools by default.
- `turn-models` lists model slugs without starting a turn.
- `turn-run` starts `agy` in the workspace with the default model and the requested mode.
- `turn-continue` resumes a conversation by id and counts its turns and tokens.
- `turn-ledger` reports executed commands in `verified_outputs`.
- `turn-structured` returns a parsed `handoff`.
- `turn-large` saves an oversized response to a file and links it.

## How to get to it (user POV)

- Call `antigravity_run`, `antigravity_continue` or `antigravity_models` from an MCP client.
- Set `return_mode` to `structured` for a parsed handoff.

## Driving it with verify.mjs

Preconditions:

- The run meets the baseline preconditions in [README.md](./README.md).

- **Discover, run and continue.** The server lists three tools. The run reaches `agy` in the workspace with `--mode accept-edits` and the default model. The follow-up keeps the conversation id and reports turn 2.

```bash
$V drive --run demo --as turn \
  '{"list":true,"expect":{"names":["antigravity_continue","antigravity_models","antigravity_run"]}}' \
  '{"tool":"antigravity_models","expect":{"ok":true,"response":{"match":"test-model"}}}' \
  '{"tool":"antigravity_run","args":{"prompt":"first task","mode":"accept-edits"},"expect":{"status":"SUCCESS","response.cwd":"$WORKSPACE","response.argv":{"match":"\"--mode\",\"accept-edits\",\"--model\",\"gemini-4-neon-high\""}}}' \
  '{"tool":"antigravity_continue","args":{"prompt":"follow up","conversation_id":"${2.conversation_id}"},"expect":{"status":"SUCCESS","conversation_id":"${2.conversation_id}","context.turns":2,"response.argv":{"match":"--conversation"}}}'
```

- **Read command results.** `verified_outputs` holds a passing, a failing and a background command.

```bash
$V drive --run demo --as turn-ledger \
  '{"tool":"antigravity_run","args":{"prompt":"ledger"},"expect":{"status":"SUCCESS","verified_outputs.0.exit_code":0,"verified_outputs.1.exit_code":1,"verified_outputs.2.status":"background"}}'
```

- **Ask for a structured handoff.** `handoff` is an object, and `agy` received `--json-schema`.

```bash
$V drive --run demo --as turn-structured \
  '{"tool":"antigravity_run","args":{"prompt":"handoff-ok","return_mode":"structured"},"expect":{"status":"SUCCESS","handoff.changes.0.path":"src/agy.ts"}}'
grep -c -e --json-schema "${TMPDIR:-/tmp}/agy-orch-mcp-verify/evidence/demo/turn-structured/workers.jsonl"
```

- **Receive a large response.** The result is marked truncated and points to the full text under the run's state directory.

```bash
$V drive --run demo --as turn-large \
  '{"tool":"antigravity_run","args":{"prompt":"large"},"expect":{"status":"SUCCESS","truncated":true,"response_artifact.path":{"match":"^$RUN/state/.*response\\.txt$"}}}'
```

- **Proof.** Cite `transcript.json` for results and `workers.jsonl` for the argv and cwd that `agy` received.

## Gotchas

- With an ordinary prompt the fixture answers with JSON describing its own invocation. `response.argv` and `response.cwd` read that JSON. A real `agy` does not answer this way.
- The server keeps `context` in memory. A continue in a second `drive` reports turn 1.
- `mode` defaults to `plan` on every call, including a continue after an `accept-edits` run.
- `preflight_warnings` reports a missing guard hook until you install one as in [setup-cli.md](./setup-cli.md). Ignore that warning here.
- `cleanup` deletes the full text of a large response, because the server saves it in the run directory. Copy it first if you need it.
- The `grep` path above assumes that `AGY_VERIFY_ROOT` is not set. If it is set, use the path that `drive` prints.
