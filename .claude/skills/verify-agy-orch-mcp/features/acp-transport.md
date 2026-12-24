# ACP transport

With `AGY_MCP_TRANSPORT=acp`, turns share a persistent `agy acp --stdio` process instead of starting one process per turn. The tools and results stay the same, and unsupported turns fall back to `agy -p`.

## Sub-features

- `acp-reuse` uses one worker process for run and continue.
- `acp-ledger` reports executed commands in `verified_outputs`.
- `acp-missing` reports a conversation that does not exist.
- `acp-fallback-structured` uses `agy -p` for a structured handoff.
- `acp-fallback-guard` uses `agy -p` while the guard hook is not installed.

## How to get to it (user POV)

- Set `AGY_MCP_TRANSPORT=acp` in the MCP server registration, install the guard hook, and call the usual tools.

## Driving it with verify.mjs

Preconditions:

- The run meets the baseline preconditions in [README.md](./README.md), and the guard hook is not installed.

- **Run without the guard hook.** The turn succeeds through `agy -p`. `workers.jsonl` has one line, and its argv starts with `-p`.

```bash
$V drive --run demo --as acp-no-guard --env AGY_MCP_TRANSPORT=acp \
  '{"tool":"antigravity_run","args":{"prompt":"inspect"},"expect":{"status":"SUCCESS","response.argv.0":"-p","preflight_warnings.0":{"match":"guard hook is missing"}}}'
```

- **Install the guard hook, then run and continue.** Both answers have the same `response.pid`, and the second turn uses the new mode.

```bash
$V cli --run demo --as acp-install -- --install-guard
$V drive --run demo --as acp --env AGY_MCP_TRANSPORT=acp \
  '{"tool":"antigravity_run","args":{"prompt":"inspect"},"expect":{"status":"SUCCESS","response.argv.0":"acp","response.session.mode":"plan"}}' \
  '{"tool":"antigravity_continue","args":{"prompt":"inspect","mode":"accept-edits","conversation_id":"${0.conversation_id}"},"expect":{"status":"SUCCESS","response.session.mode":"accept-edits","response.session.sessionId":"${0.conversation_id}"}}' \
  '{"tool":"antigravity_run","args":{"prompt":"tools"},"expect":{"verified_outputs.0.exit_code":0,"verified_outputs.1.exit_code":2}}' \
  '{"tool":"antigravity_continue","args":{"prompt":"x","conversation_id":"055a398f-db14-4c5f-abbb-1bf03f8120a7"},"expect":{"isError":true,"status":"CONVERSATION_NOT_FOUND"}}' \
  '{"tool":"antigravity_run","args":{"prompt":"handoff-ok","return_mode":"structured"},"expect":{"status":"SUCCESS","handoff.summary":"completed task"}}'
```

- **Remove the guard hook.** The run meets the baseline preconditions again.

```bash
$V cli --run demo --as acp-uninstall -- --uninstall-guard
```

- **Proof.** Cite `workers.jsonl` from `acp`, which has two lines. One is the `acp --stdio` process for the first four turns. The other is the `-p` process for the structured turn.

## Gotchas

- A successful result does not prove that the turn used ACP, because the fallbacks also succeed. Check argv.
- `inspect`, `tools` and `echo:` are prompts of the ACP fixture. The `-p` fixture treats them as ordinary prompts.
- Compare pids within one `drive`. Each `drive` starts a new server and a new worker.
