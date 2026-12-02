import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../dist/config.js";
import { ProcessRunner } from "../dist/process.js";
import { MAX_TURN_SECONDS, runAgy } from "../dist/agy.js";
import { toToolResult } from "../dist/result.js";
import {
  createAntigravityWorker,
  buildWorkerPrompt,
  buildResumePrompt,
  buildDenialResumePrompt,
} from "../dist/workers/antigravity-worker.js";
import {
  classifyFailure,
  normalizeStackTrace,
  normalizePath,
  computeCoarseFingerprint,
  computeFineFingerprint,
} from "../dist/workers/failure-classifier.js";
import {
  decideRoutingAction,
  shouldEscalateToReasoning,
  resolveWorkerModel,
  selectInitialWorkerTier,
} from "../dist/workers/routing-policy.js";

// Test-only mock adapter helper
function createMockWorkerAdapter(handler) {
  return {
    execute(request) {
      return handler(request);
    },
  };
}

const fixtureAgy = fileURLToPath(
  new URL("./fixtures/agy.mjs", import.meta.url),
);

// Helper to create a base mock task spec
function createMockTask(overrides = {}) {
  return {
    id: "task-test-1",
    objective: "Implement user authentication tokens",
    scope: {
      include: ["src/auth/**", "test/auth/**"],
      exclude: ["src/auth/legacy/**"],
    },
    owns: ["src/auth/**", "test/auth/**"],
    acceptance: [
      "pnpm test test/auth passes with exit code 0",
      "Token rotation regression test is added",
    ],
    worker: {
      tier: "fast",
      timeout_ms: 30000,
    },
    ...overrides,
  };
}

// Helper to create a base worker execution request
function createMockExecutionRequest(overrides = {}) {
  const task = overrides.task ?? createMockTask();
  return {
    task,
    workspace: process.cwd(),
    runId: "run_test_123",
    traceId: "tr_test_456",
    attemptId: "att_test_1",
    tier: "fast",
    timeoutMs: 30000,
    ...overrides,
  };
}

test("Worker Adapter & Mock Adapter", async () => {
  const mockAdapter = createMockWorkerAdapter(async (req) => ({
    status: "succeeded",
    stdout: `Task ${req.task.id} finished`,
    stderr: "",
    exitCode: 0,
    model: "mock-model",
    usage: { total_tokens: 100 },
  }));

  const res = await mockAdapter.execute(createMockExecutionRequest());
  assert.equal(res.status, "succeeded");
  assert.equal(res.stdout, "Task task-test-1 finished");
  assert.equal(res.exitCode, 0);
  assert.equal(res.model, "mock-model");
  assert.equal(res.usage?.total_tokens, 100);
});

test("Antigravity Worker - Prompt Builder", () => {
  const req = createMockExecutionRequest({
    failureContext:
      "DETERMINISTIC_TEST_FAILURE: 1 failing test: auth-rotation.test.ts",
  });
  const prompt = buildWorkerPrompt(req);

  // Verifies objective is present
  assert.ok(prompt.includes("Implement user authentication tokens"));
  // Verifies scope include & exclude
  assert.ok(prompt.includes("src/auth/**, test/auth/**"));
  assert.ok(prompt.includes("src/auth/legacy/**"));
  // Verifies exclusive ownership
  assert.ok(prompt.includes("Exclusive Write Ownership"));
  assert.ok(
    prompt.includes("ANY MODIFICATION OUTSIDE THESE PATHS WILL BE REJECTED"),
  );
  // Verifies acceptance criteria
  assert.ok(prompt.includes("Token rotation regression test is added"));
  // Verifies failure context / repair evidence
  assert.ok(prompt.includes("auth-rotation.test.ts"));
  // Verifies anti-recursion & anti-reverse-delegation directives
  assert.ok(prompt.includes("DO NOT recursively invoke agy-orch-mcp"));
  assert.ok(prompt.includes("DO NOT reverse delegate back to the host"));
});

test("Antigravity Worker - Execution with Fixture CLI", async (t) => {
  const tempStateRoot = mkdtempSync(
    path.join(os.tmpdir(), "agy-workers-state-"),
  );
  const tempEnvRoot = path.join(tempStateRoot, "env");
  t.after(() => rmSync(tempStateRoot, { recursive: true, force: true }));
  const config = loadConfig({
    AGY_MCP_BIN: fixtureAgy,
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_ENV_ROOT: tempEnvRoot,
    AGY_ORCH_STORAGE_DIR: path.join(tempStateRoot, "storage"),
  });
  const runner = new ProcessRunner(2);
  t.after(() => runner.close());

  const worker = createAntigravityWorker(config, runner);

  await t.test("Successful execution maps response and exit 0", async () => {
    const req = createMockExecutionRequest({
      task: createMockTask({ objective: "simple ok task" }),
    });
    const res = await worker.execute(req);

    assert.equal(res.status, "succeeded");
    assert.equal(res.exitCode, 0);
    assert.ok(res.stdout.length > 0);
    assert.equal(typeof res.conversationId, "string");

    // Raw stdout fidelity: contains envelope metadata absent from parsed response
    assert.ok(res.stdout.includes('"duration_seconds":0.01'));
    assert.ok(res.stdout.includes('"event":"init"'));
    assert.ok(res.stdout.includes('"event":"result"'));
    // Trailing newline preserved
    assert.ok(res.stdout.endsWith("\n"));
  });

  await t.test(
    "Preserves denied actions as POLICY_DENIED even on exit 0",
    async () => {
      const req = createMockExecutionRequest({
        task: createMockTask({ objective: "denied" }),
      });
      const res = await worker.execute(req);

      assert.equal(res.status, "failed");
      assert.equal(res.failureClass, "POLICY_DENIED");
      assert.ok(
        res.message?.includes("Policy denied") ||
          res.message?.includes("denied action"),
      );

      // Preserves raw partial stdout with denied_actions metadata and trailing newline
      assert.ok(res.stdout.includes('"denied_actions"'));
      assert.ok(res.stdout.endsWith("\n"));
    },
  );

  await t.test(
    "Continues the conversation after a refused call instead of failing",
    async () => {
      const reasons = [];
      const req = createMockExecutionRequest({
        task: createMockTask({ objective: "denied" }),
        resume: {
          consume: (reason) => {
            reasons.push(reason);
            return true;
          },
        },
      });
      const res = await worker.execute(req);

      assert.equal(res.status, "succeeded");
      assert.equal(res.turns, 2);
      assert.deepEqual(reasons, ["POLICY_DENIED"]);
      assert.ok(res.stdout.includes("headless permission policy refused"));
    },
  );

  await t.test(
    "Fails as POLICY_DENIED when no resume budget is left",
    async () => {
      const req = createMockExecutionRequest({
        task: createMockTask({ objective: "denied" }),
        resume: { consume: () => false },
      });
      const res = await worker.execute(req);

      assert.equal(res.status, "failed");
      assert.equal(res.failureClass, "POLICY_DENIED");
      assert.equal(res.turns, 1);
    },
  );

  await t.test("Handles CLI timeout as WORKER_TIMEOUT", async () => {
    const req = createMockExecutionRequest({
      task: createMockTask({ objective: "hang" }),
      timeoutMs: 300,
    });
    const res = await worker.execute(req);

    assert.equal(res.status, "failed");
    assert.equal(res.failureClass, "WORKER_TIMEOUT");
    assert.ok(
      res.message?.includes("timeout") ||
        res.message?.includes("exceeded") ||
        res.message?.includes("cap"),
    );

    // Partial output emitted before hang is preserved in rawStdout
    assert.ok(res.stdout.includes('"event":"init"'));
  });

  await t.test("Diagnostic stderr and exit code preservation", async () => {
    const req = createMockExecutionRequest({
      task: createMockTask({ objective: "stderr" }),
    });
    const res = await worker.execute(req);

    assert.equal(res.status, "failed");
    assert.equal(res.exitCode, 2);
    assert.ok(res.stderr.length >= 4000);
    assert.ok(res.stderr.includes("diagnostic "));
    assert.ok(res.stdout.includes('"duration_seconds":0.01'));
  });

  await t.test(
    "Raw stdout never leaks into legacy MCP toToolResult output",
    async () => {
      const runResult = await runAgy(
        {
          prompt: "simple ok task",
          workspace: process.cwd(),
        },
        config,
        runner,
      );

      // Verify runResult has rawStdout populated internally with full stream events
      assert.ok(
        typeof runResult.rawStdout === "string" &&
          runResult.rawStdout.length > 0,
      );
      assert.ok(runResult.rawStdout.includes('"duration_seconds":0.01'));
      assert.ok(runResult.rawStdout.includes('"event":"init"'));
      assert.ok(runResult.rawStdout.includes('"event":"step_update"'));

      // Verify toToolResult explicitly excludes rawStdout stream envelopes from both text and structuredContent
      const toolResult = toToolResult(runResult, 40_000);
      assert.equal(toolResult.structuredContent?.rawStdout, undefined);
      assert.ok(!toolResult.content[0].text.includes('"rawStdout"'));
      assert.ok(!toolResult.content[0].text.includes('"event":"init"'));
      assert.ok(!toolResult.content[0].text.includes('"event":"step_update"'));
    },
  );

  await t.test("Propagates pre-aborted cancellation", async () => {
    const controller = new AbortController();
    controller.abort();

    const req = createMockExecutionRequest({
      signal: controller.signal,
    });
    const res = await worker.execute(req);

    assert.equal(res.status, "cancelled");
    assert.ok(
      res.message?.includes("cancelled") || res.message?.includes("aborted"),
    );
  });

  await t.test("Empty response classified as INTERNAL_ERROR", async () => {
    const req = createMockExecutionRequest({
      task: createMockTask({ objective: "empty" }),
    });
    const res = await worker.execute(req);

    assert.equal(res.status, "failed");
    assert.equal(res.failureClass, "INTERNAL_ERROR");
  });

  await t.test(
    "Explicit model override in task is passed through",
    async () => {
      const req = createMockExecutionRequest({
        task: createMockTask({
          worker: { tier: "reasoning", model: "custom-reasoning-model" },
        }),
        tier: "reasoning",
      });
      const res = await worker.execute(req);

      assert.equal(res.model, "custom-reasoning-model");
    },
  );

  await t.test(
    "Passes bounded queueTimeoutMs and waits in FIFO queue when ProcessRunner slots saturate",
    async (st) => {
      const singleSlotRunner = new ProcessRunner(1);
      st.after(() => singleSlotRunner.close());

      const observedQueueTimeouts = [];
      const origRun = singleSlotRunner.run.bind(singleSlotRunner);
      singleSlotRunner.run = (opts) => {
        observedQueueTimeouts.push(opts.queueTimeoutMs);
        return origRun(opts);
      };

      const singleWorker = createAntigravityWorker(config, singleSlotRunner);

      // Verify bounding: capped at MAX_TURN_SECONDS * 1000 and floored at 0
      const cappedRes = await singleWorker.execute(
        createMockExecutionRequest({
          task: createMockTask({ objective: "simple ok task" }),
          timeoutMs: (MAX_TURN_SECONDS + 500) * 1_000,
        }),
      );
      assert.equal(cappedRes.status, "succeeded");
      assert.equal(observedQueueTimeouts.at(-1), MAX_TURN_SECONDS * 1_000);

      const zeroRes = await singleWorker.execute(
        createMockExecutionRequest({
          task: createMockTask({ objective: "simple ok task" }),
          timeoutMs: -50,
        }),
      );
      assert.equal(zeroRes.status, "succeeded");
      assert.equal(observedQueueTimeouts.at(-1), 0);

      // Verify FIFO waiting avoids immediate BUSY crash when slot is saturated
      const barrier = path.join(tempStateRoot, "queue-barrier");
      const firstPromise = singleWorker.execute(
        createMockExecutionRequest({
          task: createMockTask({ objective: `wait:${barrier}` }),
          timeoutMs: 10_000,
        }),
      );

      for (let i = 0; i < 100 && !existsSync(`${barrier}.ready`); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(
        existsSync(`${barrier}.ready`),
        true,
        "First worker must occupy the single ProcessRunner slot",
      );

      const secondPromise = singleWorker.execute(
        createMockExecutionRequest({
          task: createMockTask({ objective: "simple ok task" }),
          timeoutMs: 10_000,
        }),
      );

      // Brief pause while slot 1 is still held: second worker should queue rather than fail BUSY
      await new Promise((r) => setTimeout(r, 60));
      writeFileSync(`${barrier}.release`, "go");

      const [firstRes, secondRes] = await Promise.all([
        firstPromise,
        secondPromise,
      ]);
      assert.equal(firstRes.status, "succeeded");
      assert.equal(secondRes.status, "succeeded");
      assert.equal(observedQueueTimeouts.at(-1), 10_000);
    },
  );

  await t.test(
    "Classifies residual BUSY after queue timeout as retryable TRANSIENT_INFRA instead of INTERNAL_ERROR",
    async (st) => {
      const singleSlotRunner = new ProcessRunner(1);
      st.after(() => singleSlotRunner.close());
      const singleWorker = createAntigravityWorker(config, singleSlotRunner);

      const barrier = path.join(tempStateRoot, "busy-barrier");
      const holderPromise = singleWorker.execute(
        createMockExecutionRequest({
          task: createMockTask({ objective: `wait:${barrier}` }),
          timeoutMs: 10_000,
        }),
      );

      try {
        for (let i = 0; i < 100 && !existsSync(`${barrier}.ready`); i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(
          existsSync(`${barrier}.ready`),
          true,
          "Holder worker must occupy the single ProcessRunner slot",
        );

        const busyRes = await singleWorker.execute(
          createMockExecutionRequest({
            task: createMockTask({ objective: "simple ok task" }),
            timeoutMs: 80,
          }),
        );

        assert.equal(busyRes.status, "failed");
        assert.equal(busyRes.failureClass, "TRANSIENT_INFRA");
        assert.match(busyRes.message ?? "", /slots stayed busy/i);

        const decision = decideRoutingAction({
          failureClass: busyRes.failureClass,
          currentTier: "fast",
        });
        assert.equal(decision.action, "retry_same_tier");
        assert.equal(decision.needsHost, false);
      } finally {
        writeFileSync(`${barrier}.release`, "go");
        const holderRes = await holderPromise;
        assert.equal(holderRes.status, "succeeded");
      }
    },
  );
});

test("Failure Classifier - Taxonomy Classification", () => {
  // Explicit override takes precedence
  assert.equal(
    classifyFailure({
      explicitFailureClass: "SEMANTIC_FAILURE",
      stdout: "rate limit exceeded",
    }),
    "SEMANTIC_FAILURE",
  );

  // Timeouts
  assert.equal(classifyFailure({ isGateTimeout: true }), "GATE_TIMEOUT");
  assert.equal(classifyFailure({ isWorkerTimeout: true }), "WORKER_TIMEOUT");
  assert.equal(classifyFailure({ isTimeout: true }), "WORKER_TIMEOUT");

  // Denied actions
  assert.equal(
    classifyFailure({ deniedActions: [{ tool: "write_to_file" }] }),
    "POLICY_DENIED",
  );

  // Policy denied keywords
  assert.equal(
    classifyFailure({
      stderr: "EACCES: permission denied, open '/etc/shadow'",
    }),
    "POLICY_DENIED",
  );
  assert.equal(
    classifyFailure({ stderr: "Error: Secret detected in patch payload" }),
    "POLICY_DENIED",
  );

  // Scope violation
  assert.equal(
    classifyFailure({
      stderr:
        "SCOPE_VIOLATION: Task modified src/unauthorized.ts which is outside task.owns",
    }),
    "SCOPE_VIOLATION",
  );

  // Patch conflict
  assert.equal(
    classifyFailure({
      stderr:
        "error: patch failed: src/auth.ts:15\nerror: patch_conflict: merge conflict detected",
    }),
    "PATCH_CONFLICT",
  );

  // Requirement ambiguity
  assert.equal(
    classifyFailure({
      stdout:
        "I cannot proceed because the requirements are ambiguous and underspecified.",
    }),
    "REQUIREMENT_AMBIGUITY",
  );
  assert.equal(
    classifyFailure({
      error: "Requirement ambiguity: conflicting instructions provided",
    }),
    "REQUIREMENT_AMBIGUITY",
  );

  // Architecture decision
  assert.equal(
    classifyFailure({
      stdout:
        "This requires an architectural decision between REST and GraphQL schemas.",
    }),
    "ARCHITECTURE_DECISION",
  );

  // Rate limit
  assert.equal(
    classifyFailure({ stderr: "HTTP 429 Too Many Requests: quota exceeded" }),
    "RATE_LIMIT",
  );
  assert.equal(
    classifyFailure({ stderr: "Resource has been exhausted (rate_limit)" }),
    "RATE_LIMIT",
  );

  // Transient infra (including ProcessRunner BUSY status/messages)
  assert.equal(
    classifyFailure({ stderr: "fetch failed: ECONNRESET: socket hang up" }),
    "TRANSIENT_INFRA",
  );
  assert.equal(
    classifyFailure({ stderr: "503 Service Unavailable: bad gateway" }),
    "TRANSIENT_INFRA",
  );
  assert.equal(classifyFailure({ status: "BUSY" }), "TRANSIENT_INFRA");
  assert.equal(
    classifyFailure({
      error: "Waited 10 seconds for a free agy slot; all 2 slots stayed busy.",
    }),
    "TRANSIENT_INFRA",
  );
  assert.equal(
    classifyFailure({
      error:
        "All 4 agy slots are in use. Wait for a call to finish or raise AGY_MCP_MAX_CONCURRENT.",
    }),
    "TRANSIENT_INFRA",
  );
  assert.equal(
    classifyFailure({
      error:
        "This conversation is already running. Wait for it to finish before continuing it.",
    }),
    "TRANSIENT_INFRA",
  );

  // Budget exhausted
  assert.equal(
    classifyFailure({ stderr: "BUDGET_EXHAUSTED: Worker call limit reached" }),
    "BUDGET_EXHAUSTED",
  );

  // Semantic failure
  assert.equal(
    classifyFailure({
      stderr:
        "SEMANTIC_FAILURE: Implementation satisfies types but acceptance criteria not met",
    }),
    "SEMANTIC_FAILURE",
  );

  // Deterministic test failure (failing tests array)
  assert.equal(
    classifyFailure({ failingTests: ["auth-test.ts"] }),
    "DETERMINISTIC_TEST_FAILURE",
  );

  // Deterministic test failure (test failure keywords)
  assert.equal(
    classifyFailure({
      stderr:
        "AssertionError: expected false to be true\n  at test/auth.test.ts:42",
    }),
    "DETERMINISTIC_TEST_FAILURE",
  );

  // Internal error
  assert.equal(
    classifyFailure({ error: "spawn_error: agy binary not found" }),
    "INTERNAL_ERROR",
  );

  // Non-zero exit code fallback
  assert.equal(
    classifyFailure({ exitCode: 1, stderr: "general build error" }),
    "DETERMINISTIC_TEST_FAILURE",
  );
});

test("Failure Classifier - Fingerprint Normalization", () => {
  const stack1 = `
    Error: Assertion failed: expected 200 to equal 401
        at /Users/developer/project/src/auth/token.ts:42:15
        at processTicksAndRejections (node:internal/process/task_queues:95:5)
        at async /Users/developer/project/test/auth/token.test.ts:88:7
        at 0x7fff5fbff430
  `;

  const stack2 = `
    Error: Assertion failed: expected 200 to equal 401
        at /var/runner/work/repo/src/auth/token.ts:52:20
        at processTicksAndRejections (node:internal/process/task_queues:95:5)
        at async /var/runner/work/repo/test/auth/token.test.ts:98:12
        at 0x7fffbeef1234
  `;

  // Normalization strips line/column numbers, hex addresses, and absolute path roots
  const norm1 = normalizeStackTrace(stack1);
  const norm2 = normalizeStackTrace(stack2);
  assert.equal(norm1, norm2);
  assert.ok(!norm1.includes(":42"));
  assert.ok(!norm1.includes(":52"));
  assert.ok(!norm1.includes("0x7fff"));

  // Path normalization
  assert.equal(
    normalizePath("C:\\repo\\src\\auth\\token.ts"),
    "src/auth/token.ts",
  );
  assert.equal(normalizePath("./src/auth/token.ts"), "src/auth/token.ts");

  // Coarse fingerprint matches across shifted line numbers, different platforms, and reordered test lists
  const coarse1 = computeCoarseFingerprint({
    failureClass: "DETERMINISTIC_TEST_FAILURE",
    errorCode: "ERR_ASSERTION",
    failingTests: ["test-b.ts", "test-a.ts"],
    outputExcerpt: stack1,
    changedPaths: ["src/auth/token.ts"],
  });

  const coarse2 = computeCoarseFingerprint({
    failureClass: "DETERMINISTIC_TEST_FAILURE",
    errorCode: "ERR_ASSERTION",
    failingTests: ["test-a.ts", "test-b.ts"],
    outputExcerpt: stack2,
    changedPaths: ["./src/auth/token.ts"],
  });

  assert.equal(coarse1, coarse2);

  // Fine fingerprint captures exact line numbers and differs
  const fine1 = computeFineFingerprint({
    failureClass: "DETERMINISTIC_TEST_FAILURE",
    errorCode: "ERR_ASSERTION",
    failingTests: ["test-a.ts"],
    outputExcerpt: stack1,
  });

  const fine2 = computeFineFingerprint({
    failureClass: "DETERMINISTIC_TEST_FAILURE",
    errorCode: "ERR_ASSERTION",
    failingTests: ["test-a.ts"],
    outputExcerpt: stack2,
  });

  assert.notEqual(fine1, fine2);
});

test("Routing Policy - Pure Routing Decisions", () => {
  // 1. INFRA and RATE_LIMIT retry at same tier within budget (never escalate)
  const infraDec = decideRoutingAction({
    failureClass: "TRANSIENT_INFRA",
    currentTier: "fast",
    attemptCount: 1,
  });
  assert.equal(infraDec.action, "retry_same_tier");
  assert.equal(infraDec.targetTier, "fast");
  assert.equal(infraDec.needsHost, false);

  const rateLimitDec = decideRoutingAction({
    failureClass: "RATE_LIMIT",
    currentTier: "fast",
    attemptCount: 1,
  });
  assert.equal(rateLimitDec.action, "retry_same_tier");
  assert.equal(rateLimitDec.targetTier, "fast");
  assert.equal(rateLimitDec.needsHost, false);

  // 2. SEMANTIC_FAILURE escalates to reasoning tier once
  const semanticFast = decideRoutingAction({
    failureClass: "SEMANTIC_FAILURE",
    currentTier: "fast",
    attemptCount: 1,
  });
  assert.equal(semanticFast.action, "escalate_reasoning");
  assert.equal(semanticFast.targetTier, "reasoning");
  assert.equal(semanticFast.needsHost, false);
  assert.equal(
    shouldEscalateToReasoning({
      failureClass: "SEMANTIC_FAILURE",
      currentTier: "fast",
    }),
    true,
  );

  // Repeated semantic failure already on reasoning tier hands off to host
  const semanticReasoning = decideRoutingAction({
    failureClass: "SEMANTIC_FAILURE",
    currentTier: "reasoning",
    attemptCount: 2,
  });
  assert.equal(semanticReasoning.action, "handoff_host");
  assert.equal(semanticReasoning.needsHost, true);

  // 3. DETERMINISTIC_TEST_FAILURE:
  // First failure retries at same tier (fast)
  const testFirst = decideRoutingAction({
    failureClass: "DETERMINISTIC_TEST_FAILURE",
    currentTier: "fast",
    attemptCount: 1,
    currentFingerprint: "fp_coarse_aaa",
  });
  assert.equal(testFirst.action, "retry_same_tier");
  assert.equal(testFirst.targetTier, "fast");
  assert.equal(testFirst.needsHost, false);

  // Different coarse fingerprint also retries at same tier (not escalating for distinct issues)
  const testDiffFp = decideRoutingAction({
    failureClass: "DETERMINISTIC_TEST_FAILURE",
    currentTier: "fast",
    attemptCount: 2,
    previousFingerprint: "fp_coarse_aaa",
    currentFingerprint: "fp_coarse_bbb",
  });
  assert.equal(testDiffFp.action, "retry_same_tier");
  assert.equal(testDiffFp.targetTier, "fast");
  assert.equal(testDiffFp.needsHost, false);

  // Repeated coarse fingerprint escalates to reasoning
  const testRepeatedFp = decideRoutingAction({
    failureClass: "DETERMINISTIC_TEST_FAILURE",
    currentTier: "fast",
    attemptCount: 2,
    previousFingerprint: "fp_coarse_aaa",
    currentFingerprint: "fp_coarse_aaa",
  });
  assert.equal(testRepeatedFp.action, "escalate_reasoning");
  assert.equal(testRepeatedFp.targetTier, "reasoning");
  assert.equal(testRepeatedFp.needsHost, false);

  // Repeated test failure on reasoning tier hands off to host
  const testRepeatedOnReasoning = decideRoutingAction({
    failureClass: "DETERMINISTIC_TEST_FAILURE",
    currentTier: "reasoning",
    attemptCount: 3,
    previousFingerprint: "fp_coarse_aaa",
    currentFingerprint: "fp_coarse_aaa",
  });
  assert.equal(testRepeatedOnReasoning.action, "handoff_host");
  assert.equal(testRepeatedOnReasoning.needsHost, true);

  // 4. Host handoff for ambiguity, architecture decision, scope violation, patch conflict
  assert.equal(
    decideRoutingAction({
      failureClass: "REQUIREMENT_AMBIGUITY",
      currentTier: "fast",
    }).action,
    "handoff_host",
  );
  assert.equal(
    decideRoutingAction({
      failureClass: "ARCHITECTURE_DECISION",
      currentTier: "fast",
    }).action,
    "handoff_host",
  );
  assert.equal(
    decideRoutingAction({
      failureClass: "SCOPE_VIOLATION",
      currentTier: "fast",
    }).action,
    "handoff_host",
  );
  assert.equal(
    decideRoutingAction({ failureClass: "PATCH_CONFLICT", currentTier: "fast" })
      .action,
    "handoff_host",
  );
  assert.equal(
    decideRoutingAction({ failureClass: "GATE_TIMEOUT", currentTier: "fast" })
      .action,
    "handoff_host",
  );
  assert.equal(
    decideRoutingAction({
      failureClass: "BUDGET_EXHAUSTED",
      currentTier: "fast",
    }).action,
    "handoff_host",
  );

  // 5. Fail-stop for policy denial & internal error
  assert.equal(
    decideRoutingAction({ failureClass: "POLICY_DENIED", currentTier: "fast" })
      .action,
    "fail_stop",
  );
  assert.equal(
    decideRoutingAction({ failureClass: "INTERNAL_ERROR", currentTier: "fast" })
      .action,
    "fail_stop",
  );
});

test("Routing Policy - Model Resolution & Tier Selection", () => {
  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_DEFAULT_MODEL: "default-gemini",
  });

  // Explicit task model overrides everything
  const explicit = resolveWorkerModel("reasoning", config, "custom-flash");
  assert.equal(explicit.model, "custom-flash");
  assert.equal(explicit.effort, "high");
  assert.equal(explicit.isExplicit, true);

  // Fast tier defaults to subagentModel / fastModel (gemini-4-hydrogen-high)
  const defaultFastRes = resolveWorkerModel("fast", config);
  assert.equal(defaultFastRes.model, "gemini-4-hydrogen-high");
  assert.equal(defaultFastRes.effort, undefined);
  assert.equal(defaultFastRes.isExplicit, false);

  // Fast tier falls back to defaultModel with low effort when fastModel is unset
  const fastFallbackRes = resolveWorkerModel("fast", {
    ...config,
    fastModel: undefined,
  });
  assert.equal(fastFallbackRes.model, "default-gemini");
  assert.equal(fastFallbackRes.effort, "low");
  assert.equal(fastFallbackRes.isExplicit, false);

  // Reasoning tier defaults to gemini-4-neon-xhigh
  const defaultReasoningRes = resolveWorkerModel("reasoning", config);
  assert.equal(defaultReasoningRes.model, "gemini-4-neon-xhigh");
  assert.equal(defaultReasoningRes.effort, undefined);
  assert.equal(defaultReasoningRes.limitationNotice, undefined);

  // Reasoning tier uses high effort and reports limitation notice when reasoningModel is absent
  const reasoningRes = resolveWorkerModel("reasoning", {
    ...config,
    reasoningModel: undefined,
  });
  assert.equal(reasoningRes.model, "default-gemini");
  assert.equal(reasoningRes.effort, "high");
  assert.equal(reasoningRes.isExplicit, false);
  assert.ok(
    reasoningRes.limitationNotice?.includes("no reasoningModel configured"),
  );

  // Initial tier selection
  assert.equal(selectInitialWorkerTier(createMockTask()), "fast");
  assert.equal(
    selectInitialWorkerTier(createMockTask({ worker: { tier: "reasoning" } })),
    "reasoning",
  );
});

test("Routing Policy - resolveWorkerModel omits effort when model slug ends with effort suffix", () => {
  const defaultModelsConfig = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
  });

  const hydrogenFast = resolveWorkerModel("fast", defaultModelsConfig);
  assert.equal(hydrogenFast.model, "gemini-4-hydrogen-high");
  assert.equal(hydrogenFast.effort, undefined);

  const neonReasoning = resolveWorkerModel("reasoning", defaultModelsConfig);
  assert.equal(neonReasoning.model, "gemini-4-neon-xhigh");
  assert.equal(neonReasoning.effort, undefined);

  for (const suffix of ["-low", "-medium", "-high", "-xhigh", "-max"]) {
    const res = resolveWorkerModel(
      "fast",
      defaultModelsConfig,
      `custom-model${suffix}`,
    );
    assert.equal(res.model, `custom-model${suffix}`);
    assert.equal(res.effort, undefined);
  }

  // Effort-suffixed Gemini 4 slugs omit --effort both as overrides and configured tier models
  const neonXhighOverride = resolveWorkerModel(
    "reasoning",
    defaultModelsConfig,
    "gemini-4-neon-xhigh",
  );
  assert.equal(neonXhighOverride.model, "gemini-4-neon-xhigh");
  assert.equal(neonXhighOverride.effort, undefined);
  assert.equal(neonXhighOverride.isExplicit, true);

  const hydrogenHighOverride = resolveWorkerModel(
    "fast",
    defaultModelsConfig,
    "gemini-4-hydrogen-high",
  );
  assert.equal(hydrogenHighOverride.model, "gemini-4-hydrogen-high");
  assert.equal(hydrogenHighOverride.effort, undefined);
  assert.equal(hydrogenHighOverride.isExplicit, true);

  const suffixedTierConfig = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_FAST_MODEL: "gemini-4-hydrogen-high",
    AGY_MCP_REASONING_MODEL: "gemini-4-neon-xhigh",
  });
  const suffixedFast = resolveWorkerModel("fast", suffixedTierConfig);
  assert.equal(suffixedFast.model, "gemini-4-hydrogen-high");
  assert.equal(suffixedFast.effort, undefined);
  assert.equal(suffixedFast.isExplicit, false);

  const suffixedReasoning = resolveWorkerModel("reasoning", suffixedTierConfig);
  assert.equal(suffixedReasoning.model, "gemini-4-neon-xhigh");
  assert.equal(suffixedReasoning.effort, undefined);
  assert.equal(suffixedReasoning.isExplicit, false);

  const plainReasoning = resolveWorkerModel(
    "reasoning",
    defaultModelsConfig,
    "plain-slug",
  );
  assert.equal(plainReasoning.model, "plain-slug");
  assert.equal(plainReasoning.effort, "high");

  const plainFast = resolveWorkerModel(
    "fast",
    defaultModelsConfig,
    "plain-slug",
  );
  assert.equal(plainFast.model, "plain-slug");
  assert.equal(plainFast.effort, "low");
});

test("Antigravity Worker - buildResumePrompt formatting and truncation bounds", () => {
  const verifiedOutputs = Array.from({ length: 12 }, (_, idx) => ({
    step_index: idx + 1,
    command: `cmd-${idx + 1}`,
    status: idx % 2 === 0 ? "completed" : "failed",
    exit_code: idx % 2 === 0 ? 0 : 1,
  }));
  const longNote = "A".repeat(1600) + "TAIL_SHOULD_BE_DROPPED";
  const manyChanges = Array.from(
    { length: 35 },
    (_, idx) => ` M src/file-${idx + 1}.ts`,
  );

  const resumePrompt = buildResumePrompt({
    ok: false,
    status: "TIMEOUT",
    response: "",
    exitCode: 3,
    conversationId: "conv-123",
    resumable: true,
    verifiedOutputs,
    partialResponse: longNote,
    workspaceChanges: manyChanges,
  });

  assert.ok(
    resumePrompt.startsWith(
      "Your previous turn was cut off by the 15-minute turn cap. Continue the same task in the same worktree.",
    ),
  );
  // First 2 of 12 verifiedOutputs omitted, last 10 (cmd-3..cmd-12) included
  assert.ok(!resumePrompt.includes("exit=0 cmd-1\n"));
  assert.ok(!resumePrompt.includes("exit=1 cmd-2\n"));
  assert.ok(resumePrompt.includes("completed exit=0 cmd-3"));
  assert.ok(resumePrompt.includes("failed exit=1 cmd-12"));

  // partialResponse capped to 1500 chars
  assert.ok(resumePrompt.includes("Last progress note:\n" + "A".repeat(1500)));
  assert.ok(!resumePrompt.includes("A".repeat(1501)));
  assert.ok(!resumePrompt.includes("TAIL_SHOULD_BE_DROPPED"));

  // workspaceChanges capped to 30 lines
  assert.ok(resumePrompt.includes("Uncommitted changes:\n M src/file-1.ts"));
  assert.ok(resumePrompt.includes(" M src/file-30.ts"));
  assert.ok(!resumePrompt.includes(" M src/file-31.ts"));

  assert.ok(
    resumePrompt.endsWith(
      "Finish the remaining work in small verified steps, then end with your final summary.",
    ),
  );
});

test("Antigravity Worker - buildDenialResumePrompt names the refusal and the way on", () => {
  const prompt = buildDenialResumePrompt({
    ok: false,
    status: "PERMISSION_DENIED",
    response: "partial",
    error:
      "agy reported denied actions. Why: not covered by permissions.allow.",
    deniedCommands: ["git ls-tree -r HEAD | tr '\\0' '\\n'"],
    workspaceChanges: [" M internal/vcs/vcs.go"],
  });

  assert.ok(prompt.startsWith("Your previous turn ended because"));
  assert.ok(prompt.includes("Refused:\n- git ls-tree -r HEAD"));
  assert.ok(prompt.includes("Why: not covered by permissions.allow."));
  assert.ok(prompt.includes("Uncommitted changes:\n M internal/vcs/vcs.go"));
  assert.ok(prompt.endsWith("then end with your final summary."));

  const bare = buildDenialResumePrompt({
    ok: false,
    status: "PERMISSION_DENIED",
    response: "",
  });
  assert.ok(!bare.includes("Refused:"));
  assert.ok(!bare.includes("Uncommitted changes:"));
});
