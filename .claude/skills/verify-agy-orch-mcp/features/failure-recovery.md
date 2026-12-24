# Recover from a failed turn

When a turn fails, the client gets `isError: true`, a specific `status`, and enough state to continue, retry later or start again.

## Sub-features

- `fail-timeout` returns a resumable `TIMEOUT` with the terminated tasks.
- `fail-denied` returns `PERMISSION_DENIED` and names the denied command.
- `fail-empty` returns `EMPTY_RESPONSE` when `agy` reports success without text.
- `fail-missing` returns `CONVERSATION_NOT_FOUND`.
- `fail-input` rejects an outside workspace, unapproved full autonomy and an oversized timeout before starting `agy`.
- `fail-busy` returns `BUSY` when every slot is in use, or queues the call when `queue_timeout_seconds` is set.

## How to get to it (user POV)

- Call `antigravity_run` or `antigravity_continue` under the failing condition.
- Set `queue_timeout_seconds` to wait for a slot.

## Driving it with verify.mjs

Preconditions:

- The run meets the baseline preconditions in [README.md](./README.md).

- **Resume after a timeout.** The first result is resumable, and the continue succeeds on the same conversation.

```bash
$V drive --run demo --as fail-timeout \
  '{"tool":"antigravity_run","args":{"prompt":"print-timeout"},"expect":{"isError":true,"status":"TIMEOUT","resumable":true,"terminated_tasks.0.description":"sleep 40"}}' \
  '{"tool":"antigravity_continue","args":{"prompt":"resume","conversation_id":"${0.conversation_id}"},"expect":{"status":"SUCCESS","conversation_id":"${0.conversation_id}"}}'
```

- **See a denied command and an empty answer.** The denial names the command. The empty answer is an error.

```bash
$V drive --run demo --as fail-denied \
  '{"tool":"antigravity_run","args":{"prompt":"denied-tail"},"expect":{"isError":true,"status":"PERMISSION_DENIED","denied_commands":["rm -rf /tmp/nope"]}}' \
  '{"tool":"antigravity_run","args":{"prompt":"empty"},"expect":{"isError":true,"status":"EMPTY_RESPONSE"}}'
```

- **Continue a missing conversation.** The error tells the client to start a new run.

```bash
$V drive --run demo --as fail-missing \
  '{"tool":"antigravity_continue","args":{"prompt":"resume","conversation_id":"055a398f-db14-4c5f-abbb-1bf03f8120a7"},"expect":{"isError":true,"status":"CONVERSATION_NOT_FOUND","error":{"match":"antigravity_run"}}}'
```

- **Send rejected input.** Each call fails, and `workers.jsonl` is empty because `agy` never started.

```bash
$V drive --run demo --as fail-input \
  '{"tool":"antigravity_run","args":{"prompt":"x","workspace":"/"},"expect":{"isError":true,"status":"CONFIG_ERROR"}}' \
  '{"tool":"antigravity_run","args":{"prompt":"x","autonomy":"full"},"expect":{"isError":true,"status":"POLICY_ERROR"}}' \
  '{"tool":"antigravity_run","args":{"prompt":"x","timeout_seconds":901},"expect":{"isError":true,"text":{"match":"<=900"}}}'
```

- **Fill the only slot.** The first call holds the slot until the file appears. The server rejects the second. The third waits, then succeeds.

```bash
$V drive --run demo --as fail-busy --env AGY_MCP_MAX_CONCURRENT=1 \
  '[{"tool":"antigravity_run","args":{"prompt":"wait:$RUN/slot"},"expect":{"status":"SUCCESS"}},{"tool":"antigravity_run","args":{"prompt":"rejected"},"expect":{"isError":true,"status":"BUSY"}},{"tool":"antigravity_run","args":{"prompt":"queued","queue_timeout_seconds":30},"expect":{"status":"SUCCESS","queue_wait_seconds":{"match":"^[1-9]"}}},{"touch":"$RUN/slot.release","after_ms":1500}]'
```

- **Proof.** Cite `transcript.json`. For `fail-input` and the rejected call, also show that `workers.jsonl` has no matching process.

## Gotchas

- `print-timeout` imitates `agy` reporting its own cap, so it returns at once. The `hang` prompt waits until the server kills it, 60 seconds after the timeout. That takes at least 70 seconds.
- The `cli` worker reports only the id above as missing. Any other id succeeds.
- Schema failures return plain text without a `status`. Assert `text`.
- A `wait:` prompt needs the `touch` step, or it holds the slot until the turn times out. Use a new file name when you repeat it in the same run. If the `.release` file already exists, the call does not wait.
