# Run a batch

A client submits a graph of tasks and gates. Each task runs in its own git worktree, gates check the combined result, and the changes come back as a patch artifact while the workspace stays unchanged.

## Sub-features

- `batch-enable` lists the batch and fetch tools when a setting turns them on.
- `batch-success` integrates dependent tasks and passes a gate.
- `batch-patch` returns the combined change as a fetchable patch.
- `batch-gate-fail` reports a failing gate.
- `batch-scope` rejects an edit outside `owns`.
- `batch-reject` refuses a cycle or a dirty workspace before any worker starts.

## How to get to it (user POV)

- Set `AGY_MCP_TOOL_SURFACE=batch` for only the batch and fetch tools.
- Set `AGY_MCP_ENABLE_BATCH=true` and `AGY_MCP_ENABLE_FETCH=true` to add them to the default tools.
- Call `antigravity_batch`, then `antigravity_fetch` with the returned `run_id`.

## Driving it with verify.mjs

Preconditions:

- The run meets the baseline preconditions in [README.md](./README.md), and the workspace is clean.
- Every command uses `--worker batch`.

- **Run two dependent tasks and a gate, then fetch.** Both tasks integrate, the gate lists both files, and artifact 11 is the combined patch.

```bash
$V drive --run demo --as batch --worker batch --env AGY_MCP_TOOL_SURFACE=batch \
  '{"list":true,"expect":{"names":["antigravity_batch","antigravity_fetch"]}}' \
  '{"tool":"antigravity_batch","args":{"schema_version":"1","workspace":{"root":"$WORKSPACE"},"tasks":[{"id":"a","objective":"Create a","scope":{"include":["src/**"]},"owns":["src/a.txt"]},{"id":"b","objective":"Create b","after":["a"],"scope":{"include":["src/**"]},"owns":["src/b.txt"]}],"gates":[{"id":"files","after":["a","b"],"command":["ls","src/a.txt","src/b.txt"]}]},"expect":{"isError":false,"status":"succeeded","tasks.0.status":"integrated","tasks.1.status":"integrated","gates.0.status":"passed"}}' \
  '{"tool":"antigravity_fetch","args":{"schema_version":"1","run_id":"${1.run_id}","selector":"gate:files:stdout"},"expect":{"content":{"match":"src/a.txt\nsrc/b.txt"}}}' \
  '{"tool":"antigravity_fetch","args":{"schema_version":"1","run_id":"${1.run_id}","artifact_id":"${1.artifacts.11.id}"},"expect":{"artifact.kind":"patch","content":{"match":"b/src/a.txt.*b/src/b.txt"}}}'
```

- **Add the tools to the default set.** The server lists all five.

```bash
$V drive --run demo --as batch-flags --worker batch --env AGY_MCP_ENABLE_BATCH=true --env AGY_MCP_ENABLE_FETCH=true \
  '{"list":true,"expect":{"names":["antigravity_batch","antigravity_continue","antigravity_fetch","antigravity_models","antigravity_run"]}}'
```

- **Fail a gate.** The task integrates, the gate reports its exit code, and the batch is `partial`.

```bash
$V drive --run demo --as batch-gate-fail --worker batch --env AGY_MCP_TOOL_SURFACE=batch \
  '{"tool":"antigravity_batch","args":{"schema_version":"1","workspace":{"root":"$WORKSPACE"},"tasks":[{"id":"a","objective":"Create a","scope":{"include":["src/**"]},"owns":["src/a.txt"]}],"gates":[{"id":"no","after":["a"],"command":["node","-e","process.exit(3)"]}],"budget":{"max_repair_attempts":0}},"expect":{"status":"partial","gates.0.status":"failed","gates.0.exit_code":3,"metrics.retries":0}}'
```

- **Edit outside the owned path.** The task fails, and its error names the file.

```bash
$V drive --run demo --as batch-scope --worker batch --env AGY_MCP_TOOL_SURFACE=batch --env BATCH_FIXTURE_SCOPE_VIOLATE=true \
  '{"tool":"antigravity_batch","args":{"schema_version":"1","workspace":{"root":"$WORKSPACE"},"tasks":[{"id":"a","objective":"Create a","scope":{"include":["src/**"]},"owns":["src/a.txt"]}]},"expect":{"status":"failed","tasks.0.error":{"match":"SCOPE_VIOLATION.*outside_scope.txt"}}}'
```

- **Submit a cycle, then a dirty workspace.** The server refuses both, and `workers.jsonl` is empty. The last command restores the workspace.

```bash
$V drive --run demo --as batch-reject --worker batch --env AGY_MCP_TOOL_SURFACE=batch \
  '{"tool":"antigravity_batch","args":{"schema_version":"1","workspace":{"root":"$WORKSPACE"},"tasks":[{"id":"a","objective":"x","after":["a"],"scope":{"include":["src/**"]},"owns":["src/a.txt"]}]},"expect":{"isError":true,"text":{"match":"Cycle detected"}}}' \
  '{"touch":"$WORKSPACE/dirty.txt"}' \
  '{"tool":"antigravity_batch","args":{"schema_version":"1","workspace":{"root":"$WORKSPACE"},"tasks":[{"id":"a","objective":"x","scope":{"include":["src/**"]},"owns":["src/a.txt"]}]},"expect":{"isError":true,"status":"failed","metrics.worker_calls":0,"summary":{"match":"uncommitted changes"}}}'
rm "${AGY_VERIFY_ROOT:-${TMPDIR:-/tmp}/agy-orch-mcp-verify}/runs/demo/workspace/dirty.txt"
```

- **Proof.** Cite `transcript.json`. Also cite `workspace.txt` from the successful batch, which shows an empty `git status`, one worktree and one commit.

## Gotchas

- The server never applies the patch to the workspace, so `src/a.txt` and `src/b.txt` are absent there.
- The fixture edits a file only when `owns` is an exact path. A pattern such as `src/**` produces no edit.
- Artifact 11 is the final patch only for two tasks and one gate. For other requests, use the last artifact of kind `patch`. Earlier patches belong to single tasks.
- The `manifest` selector returns the original batch request.
- By default a failing gate gets one repair worker. Set `budget.max_repair_attempts` or the gate's `on_fail.repair_attempts` to 0 to see the failure alone.
- Do not use the `cli` worker here. It edits nothing.
