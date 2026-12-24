import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  ACP_AUTH_REQUIRED,
  ACP_SESSION_NOT_FOUND,
  AcpClient,
  AcpLedger,
  AcpPool,
  AcpRpcError,
  NdjsonLineParser,
  RPC_INTERNAL_ERROR,
  buildAcpArgs,
  cancelPermissionOutcome,
  ensureSecureDir,
  isAuthRequiredError,
  isSessionNotFoundError,
  pruneOrphanAcpTempDirs,
  requiresCliFallback,
  resolveAcpTempBase,
  runAgyViaAcp,
  selectPermissionOutcome,
} from "../dist/acp/index.js";
import { runAgy } from "../dist/agy.js";
import { ArtifactStore } from "../dist/artifacts/store.js";
import { loadConfig } from "../dist/config.js";
import { pruneEnvRoots } from "../dist/isolation.js";
import { ProcessRunner } from "../dist/process.js";
import { createAntigravityWorker } from "../dist/workers/antigravity-worker.js";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const FAKE_ACP_BIN = fileURLToPath(
  new URL("./fixtures/fake-agy-acp.mjs", import.meta.url),
);
const FAKE_CLI_BIN = fileURLToPath(
  new URL("./fixtures/agy.mjs", import.meta.url),
);
const SERVER_ENTRY = fileURLToPath(
  new URL("../dist/index.js", import.meta.url),
);

function makeTempDir(t, prefix = "agy-acp-test-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeGitWorkspace(t, prefix = "agy-acp-git-") {
  const dir = makeTempDir(t, prefix);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  writeFileSync(path.join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function makeConfig(tmpRoot, workspace, overrides = {}) {
  const envRoot = path.join(tmpRoot, "env");
  const cacheRoot = path.join(tmpRoot, "cache");
  const tempBaseDir = path.join(tmpRoot, "acp-temp");
  const hooksPath = path.join(tmpRoot, "hooks.json");
  const permissionSettingsPath = path.join(tmpRoot, "agy-settings.json");
  mkdirSync(envRoot, { recursive: true });
  mkdirSync(cacheRoot, { recursive: true });
  return {
    bin: FAKE_ACP_BIN,
    defaultWorkspace: workspace,
    defaultModel: "gemini-helium-high",
    subagentModel: "gemini-4-hydrogen-high",
    maxBufferBytes: 8 * 1024 * 1024,
    maxConcurrent: 8,
    allowFullAutonomy: false,
    guard: true,
    envIsolation: "off",
    envRoot,
    cacheRoot,
    hooksPath,
    permissionSettingsPath,
    tempBaseDir,
    ...overrides,
  };
}

function makePool(tmpRoot, overrides = {}) {
  return new AcpPool({
    maxConcurrent: 8,
    idleTimeoutMs: 60_000,
    closeGraceMs: 500,
    tempBaseDir: path.join(tmpRoot, "acp-temp"),
    ...overrides,
  });
}

test("NDJSON line parser handles partial chunks, CRLF, stray non-JSON, and oversized lines", () => {
  const messages = [];
  const invalid = [];
  const oversized = [];
  const parser = new NdjsonLineParser({
    maxLineBytes: 128,
    onMessage: (msg) => messages.push(msg),
    onInvalidLine: (line) => invalid.push(line),
    onLineTooLong: (len) => oversized.push(len),
  });

  parser.push('I1201 stray log line\r\n{"jsonrpc":"2.0",');
  parser.push('"id":1,"result":{"ok":true}}\r\n\n');
  parser.push(`{"oversized":"${"x".repeat(200)}"}\n`);
  parser.push('{"jsonrpc":"2.0","method":"session/update","params":{}}');
  parser.flush();

  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], {
    jsonrpc: "2.0",
    id: 1,
    result: { ok: true },
  });
  assert.equal(messages[1].method, "session/update");
  assert.deepEqual(invalid, ["I1201 stray log line"]);
  assert.equal(oversized.length, 1);
  assert.ok(oversized[0] > 128);
});

test("protocol error classifiers and double-nested permission outcome helpers", () => {
  assert.equal(
    isSessionNotFoundError(
      new AcpRpcError(
        ACP_SESSION_NOT_FOUND,
        "Session not found: abc",
        "session/load",
      ),
    ),
    true,
  );
  assert.equal(
    isSessionNotFoundError(
      new AcpRpcError(
        RPC_INTERNAL_ERROR,
        "Failed to read session abc; retry, or load it with session/load",
        "session/resume",
      ),
    ),
    true,
  );
  assert.equal(
    isSessionNotFoundError(
      new AcpRpcError(
        RPC_INTERNAL_ERROR,
        "Internal server error: OOM",
        "session/resume",
      ),
    ),
    false,
  );
  assert.equal(
    isAuthRequiredError(
      new AcpRpcError(
        ACP_AUTH_REQUIRED,
        "Authentication required",
        "session/new",
      ),
    ),
    true,
  );

  assert.deepEqual(selectPermissionOutcome("reject-1"), {
    outcome: { outcome: "selected", optionId: "reject-1" },
  });
  assert.deepEqual(cancelPermissionOutcome(), {
    outcome: { outcome: "cancelled" },
  });
});

test("buildAcpArgs maps autonomy and flags accurately", () => {
  assert.deepEqual(buildAcpArgs({ autonomy: "safe" }), ["acp", "--stdio"]);
  assert.deepEqual(
    buildAcpArgs({
      autonomy: "sandbox",
      processPerSession: true,
      logFile: "/tmp/acp.log",
      disableTelemetry: true,
      addDirs: ["/a", "/b"],
    }),
    [
      "acp",
      "--stdio",
      "--sandbox",
      "--process-per-session",
      "--log-file",
      "/tmp/acp.log",
      "--disable-telemetry",
      "--add-dir",
      "/a",
      "--add-dir",
      "/b",
    ],
  );
  assert.deepEqual(buildAcpArgs({ autonomy: "full" }), [
    "acp",
    "--stdio",
    "--dangerously-skip-permissions",
  ]);
});

test("ensureSecureDir and resolveAcpTempBase enforce 0o700 and reject symlinks", (t) => {
  const root = makeTempDir(t);
  const secure = resolveAcpTempBase(root);
  const st = statSync(secure);
  assert.equal(st.isDirectory(), true);
  if (process.platform !== "win32") {
    assert.equal(st.mode & 0o777, 0o700);
  }

  const target = path.join(root, "real-target");
  mkdirSync(target, { recursive: true });
  const link = path.join(root, "symlink-dir");
  symlinkSync(target, link);
  assert.throws(() => ensureSecureDir(link), /symlink/i);
});

test("requiresCliFallback detects structuredHandoff and leading slash prompts", () => {
  const structured = requiresCliFallback({
    prompt: "inspect src/",
    structuredHandoff: true,
  });
  assert.equal(structured.fallback, true);
  assert.match(structured.reason ?? "", /json-schema/i);

  const slash = requiresCliFallback({ prompt: "  /plan review code" });
  assert.equal(slash.fallback, true);
  assert.match(slash.reason ?? "", /slash/i);

  const normal = requiresCliFallback({ prompt: "inspect src/acp/client.ts" });
  assert.equal(normal.fallback, false);
  assert.equal(normal.reason, undefined);
});

test("AcpLedger handles tool_call upserts, null resets, executor errors, usage deltas, and denials", () => {
  const ledger = new AcpLedger({ baselineUsedTokens: 1_000 });
  assert.equal(
    ledger.pushUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking" },
    }),
    "thought",
  );
  ledger.pushUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "t1",
    kind: "execute",
    name: "run_command",
    status: "pending",
    rawInput: { CommandLine: '"echo hi"' },
    content: [{ type: "text", text: "old" }],
  });
  // Omitted kind/name/rawInput persist; content replaces wholesale; null clears.
  ledger.pushUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "t1",
    status: "completed",
    content: null,
    rawOutput: "Command exited with code 0.\n\nCommand output:\nhi\n",
  });
  ledger.pushUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "t2",
    kind: "read",
    title: "read file",
    status: "completed",
  });
  ledger.pushUpdate({
    sessionUpdate: "usage_update",
    used: 1_450,
    size: 1_048_576,
  });
  ledger.pushUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Done." },
  });

  const cmds = ledger.commands();
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].command, "echo hi");
  assert.equal(cmds[0].status, "completed");
  assert.equal(cmds[0].exit_code, 0);
  assert.equal(cmds[0].output_tail, "hi");
  assert.equal(ledger.turnTokens(), 450);
  assert.equal(ledger.usage()?.used, 1_450);
  assert.equal(ledger.executorError(), undefined);

  const errLedger = new AcpLedger();
  errLedger.pushUpdate({
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: "\n⚠ agent executor error: 429 rate limited",
    },
  });
  assert.match(errLedger.executorError() ?? "", /agent executor error.*429/i);
});

test("AcpClient handles handshake, stray stdout, split CRLF chunks, log file creation, and auth recovery", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const client = new AcpClient({
    bin: FAKE_ACP_BIN,
    cwd: workspace,
    autonomy: "safe",
    tempBaseDir: tmp,
    env: {
      FAKE_ACP_REQUIRE_AUTH: "1",
      FAKE_ACP_EMIT_STRAY_STDOUT: "1",
      FAKE_ACP_SPLIT_CHUNKS: "1",
      GEMINI_API_KEY: "test-secret-key",
    },
  });
  t.after(async () => {
    await client.close();
  });

  const init = await client.connect();
  assert.equal(init.protocolVersion, 1);
  assert.equal(init.agentInfo?.version, "1.5.21");

  const logPath = client.getOwnedLogFile();
  assert.ok(logPath && existsSync(logPath));
  assert.match(readFileSync(logPath, "utf8"), /fake-agy-acp started/);

  // First session/new triggers -32000 -> authenticate("gemini-api-key") -> retry succeeds!
  const session = await client.sessionNew({ cwd: workspace });
  assert.ok(session.sessionId);

  // Missing session/load returns -32002; missing session/resume returns -32603.
  await assert.rejects(
    () => client.sessionLoad({ sessionId: "missing-load", cwd: workspace }),
    (err) =>
      err instanceof AcpRpcError &&
      err.code === -32002 &&
      isSessionNotFoundError(err),
  );
  await assert.rejects(
    () => client.sessionResume({ sessionId: "missing-resume", cwd: workspace }),
    (err) =>
      err instanceof AcpRpcError &&
      err.code === -32603 &&
      isSessionNotFoundError(err),
  );

  await client.close();
  assert.equal(existsSync(logPath), false);
});

test("AcpClient auth recovery does not loop when GEMINI_API_KEY is missing or invalid", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");

  const noKeyClient = new AcpClient({
    bin: FAKE_ACP_BIN,
    cwd: workspace,
    autonomy: "safe",
    tempBaseDir: tmp,
    env: {
      FAKE_ACP_REQUIRE_AUTH: "1",
      GEMINI_API_KEY: "",
    },
  });
  t.after(async () => {
    await noKeyClient.close();
  });
  await noKeyClient.connect();
  await assert.rejects(
    () => noKeyClient.sessionNew({ cwd: workspace }),
    (err) => isAuthRequiredError(err),
  );

  const badKeyClient = new AcpClient({
    bin: FAKE_ACP_BIN,
    cwd: workspace,
    autonomy: "safe",
    tempBaseDir: tmp,
    env: {
      FAKE_ACP_REQUIRE_AUTH: "1",
      GEMINI_API_KEY: "bad-key",
    },
  });
  t.after(async () => {
    await badKeyClient.close();
  });
  await badKeyClient.connect();
  await assert.rejects(
    () => badKeyClient.sessionNew({ cwd: workspace }),
    (err) => isAuthRequiredError(err),
  );
});

test("runAgyViaAcp enforces POLICY_ERROR before spawning any worker", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const config = makeConfig(tmp, workspace, { allowFullAutonomy: false });
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  const res = await runAgyViaAcp(
    { prompt: "echo:nope", workspace, autonomy: "full" },
    config,
    pool,
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, "POLICY_ERROR");
  assert.match(res.error ?? "", /AGY_MCP_ALLOW_FULL_AUTONOMY/);
  assert.equal(pool.stats().workerCount, 0);
});

test("runAgyViaAcp enforces model+effort ordering, warm reuse, and mode re-application on resume after close", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const stateDir = path.join(tmp, "fake-state");
  const config = makeConfig(tmp, workspace, {
    acpEnv: { FAKE_ACP_STATE_DIR: stateDir },
  });
  const pool1 = makePool(tmp);
  t.after(async () => {
    await pool1.close();
  });

  // Turn 1: explicit base model + effort -> set_model FIRST, then set_config_option("thought_level").
  const r1 = await runAgyViaAcp(
    {
      prompt: "inspect",
      workspace,
      mode: "accept-edits",
      model: "gemini-4-neon",
      effort: "xhigh",
    },
    config,
    pool1,
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.status, "SUCCESS");
  assert.ok(r1.conversationId);
  const info1 = JSON.parse(r1.response);
  assert.equal(info1.session.mode, "accept-edits");
  assert.equal(info1.session.model, "gemini-4-neon");
  assert.equal(info1.session.effort, "xhigh");
  assert.equal(info1.env.AGY_ORCH_MCP_GUARD, "1");
  assert.equal(info1.env.AGY_ORCH_MCP_SUBAGENT_MODEL, "gemini-4-hydrogen-high");

  const methods1 = info1.session.callLog.map((c) => c.method);
  const setModelIdx = methods1.indexOf("session/set_model");
  const setConfigIdx = methods1.indexOf("session/set_config_option");
  assert.ok(setModelIdx > 0 && setConfigIdx > setModelIdx);

  // Turn 2: warm session reuse on same conversationId -> same worker PID, no redundant resume or setters!
  const r2 = await runAgyViaAcp(
    {
      prompt: "inspect",
      workspace,
      conversationId: r1.conversationId,
      mode: "accept-edits",
      model: "gemini-4-neon",
      effort: "xhigh",
    },
    config,
    pool1,
  );
  assert.equal(r2.ok, true);
  const info2 = JSON.parse(r2.response);
  assert.equal(info2.pid, info1.pid);
  assert.equal(info2.session.reopened, false);
  assert.equal(
    info2.session.callLog.filter((c) => c.method === "session/set_mode").length,
    1,
  );

  // Turn 3: warm session with changed mode & effort-suffixed model without explicit effort override.
  const r3 = await runAgyViaAcp(
    {
      prompt: "inspect",
      workspace,
      conversationId: r1.conversationId,
      mode: "plan",
      model: "gemini-4-neon-xhigh",
    },
    config,
    pool1,
  );
  assert.equal(r3.ok, true);
  const info3 = JSON.parse(r3.response);
  assert.equal(info3.pid, info1.pid);
  assert.equal(info3.session.mode, "plan");
  assert.equal(info3.session.model, "gemini-4-neon-xhigh");
  assert.equal(info3.session.effort, "xhigh");
  // Effort was NOT passed explicitly on Turn 3, so set_config_option should not be called a second time.
  assert.equal(
    info3.session.callLog.filter(
      (c) => c.method === "session/set_config_option",
    ).length,
    1,
  );

  // Close pool1 (which calls session/close -> fake server resets mode to "default" on next resume!).
  await pool1.close();

  // Turn 4 in fresh pool2: session/resume triggers mode-reset quirk, bridge MUST re-apply mode!
  const pool2 = makePool(tmp);
  t.after(async () => {
    await pool2.close();
  });
  const r4 = await runAgyViaAcp(
    {
      prompt: "inspect",
      workspace,
      conversationId: r1.conversationId,
      mode: "accept-edits",
      model: "gemini-4-neon-high",
    },
    config,
    pool2,
  );
  assert.equal(r4.ok, true);
  const info4 = JSON.parse(r4.response);
  assert.equal(info4.session.reopened, true);
  assert.equal(info4.session.mode, "accept-edits");
  assert.equal(info4.session.model, "gemini-4-neon-high");
});

test("runAgyViaAcp classifies missing session (-32603), unavailable auto mode (-32602), executor errors, tools, and unknown requests", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const config = makeConfig(tmp, workspace);
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  // Missing session on session/resume (-32603) -> CONVERSATION_NOT_FOUND
  const missing = await runAgyViaAcp(
    { prompt: "echo:hi", workspace, conversationId: "nonexistent-uuid" },
    config,
    pool,
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.status, "CONVERSATION_NOT_FOUND");
  assert.match(missing.error ?? "", /not found/i);

  // Mode "auto" without sandbox -> -32602 ERROR
  const badAuto = await runAgyViaAcp(
    { prompt: "echo:hi", workspace, autonomy: "safe", mode: "auto" },
    config,
    pool,
  );
  assert.equal(badAuto.ok, false);
  assert.equal(badAuto.status, "ERROR");
  assert.match(badAuto.error ?? "", /auto/i);

  // Silent error-as-end_turn (`⚠ agent executor error:`) -> ERROR
  const execErr = await runAgyViaAcp(
    { prompt: "executor-error:403 quota exhausted", workspace },
    config,
    pool,
  );
  assert.equal(execErr.ok, false);
  assert.equal(execErr.status, "ERROR");
  assert.match(
    execErr.error ?? "",
    /agent executor error.*403 quota exhausted/i,
  );

  // tool_call / tool_call_update + usage_update -> verifiedOutputs + turnTokens
  const toolsRes = await runAgyViaAcp(
    { prompt: "tools", workspace },
    config,
    pool,
  );
  assert.equal(toolsRes.ok, true);
  assert.equal(toolsRes.status, "SUCCESS");
  assert.equal(toolsRes.response, "Tools finished");
  assert.equal(toolsRes.turnTokens, 1_250);
  assert.equal(toolsRes.verifiedOutputs?.length, 2);
  assert.equal(toolsRes.verifiedOutputs[0].command, "pnpm test");
  assert.equal(toolsRes.verifiedOutputs[0].status, "completed");
  assert.equal(toolsRes.verifiedOutputs[0].exit_code, 0);
  assert.match(
    toolsRes.verifiedOutputs[0].output_tail ?? "",
    /all 12 tests passed/,
  );
  assert.equal(toolsRes.verifiedOutputs[1].command, "npm run lint");
  assert.equal(toolsRes.verifiedOutputs[1].status, "failed");
  assert.equal(toolsRes.verifiedOutputs[1].exit_code, 2);

  // Unknown Agent->Client request (`elicitation/create`) immediately returns -32601
  const unknownReq = await runAgyViaAcp(
    { prompt: "unknown-request", workspace },
    config,
    pool,
  );
  assert.equal(unknownReq.ok, true);
  assert.equal(unknownReq.response, "unknown-request-reply:-32601");

  // Empty response & refusal
  const emptyRes = await runAgyViaAcp(
    { prompt: "empty", workspace },
    config,
    pool,
  );
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.status, "EMPTY_RESPONSE");

  const refusalRes = await runAgyViaAcp(
    { prompt: "refusal", workspace },
    config,
    pool,
  );
  assert.equal(refusalRes.ok, false);
  assert.equal(refusalRes.status, "ERROR");
  assert.match(refusalRes.error ?? "", /refused/i);
});

test("runAgyViaAcp permission handling across safe, sandbox, full, and plan modes + worker isolation", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeGitWorkspace(t);
  const config = makeConfig(tmp, workspace, { allowFullAutonomy: true });
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  // 1. Safe autonomy rejects with reject_once, captures deniedCommands + workspaceChanges
  const safeDenied = await runAgyViaAcp(
    {
      prompt: "permission-command:dirty",
      workspace,
      autonomy: "safe",
      mode: "accept-edits",
    },
    config,
    pool,
  );
  assert.equal(safeDenied.ok, false);
  assert.equal(safeDenied.status, "PERMISSION_DENIED");
  assert.deepEqual(safeDenied.deniedCommands, ["dirty"]);
  assert.ok(safeDenied.deniedActions && safeDenied.deniedActions.length === 1);
  assert.ok(
    safeDenied.workspaceChanges?.some((line) =>
      line.includes("side-effect.txt"),
    ),
  );
  assert.ok(safeDenied.partialResponse);

  // 2. Fallback to cancelled when reject_once option is absent
  const noReject = await runAgyViaAcp(
    {
      prompt: "permission-no-reject-option",
      workspace,
      autonomy: "safe",
      mode: "accept-edits",
    },
    config,
    pool,
  );
  assert.equal(noReject.ok, false);
  assert.equal(noReject.status, "PERMISSION_DENIED");
  assert.match(noReject.partialResponse ?? "", /Denied via cancelled/);

  // 3. Sandbox autonomy rejects escalated permission request and uses --sandbox worker
  const sandboxDenied = await runAgyViaAcp(
    {
      prompt: "permission-command:curl https://example.com",
      workspace,
      autonomy: "sandbox",
      mode: "auto",
    },
    config,
    pool,
  );
  assert.equal(sandboxDenied.ok, false);
  assert.equal(sandboxDenied.status, "PERMISSION_DENIED");
  assert.deepEqual(sandboxDenied.deniedCommands, ["curl https://example.com"]);

  // 4. Full autonomy + accept-edits selects allow_once (and allow_always fallback)
  const fullAllowOnce = await runAgyViaAcp(
    {
      prompt: "permission-command:npm test",
      workspace,
      autonomy: "full",
      mode: "accept-edits",
    },
    config,
    pool,
  );
  assert.equal(fullAllowOnce.ok, true);
  assert.equal(fullAllowOnce.response, "Approved via allow-once-1");

  const fullAllowAlways = await runAgyViaAcp(
    {
      prompt: "permission-only-allow-always",
      workspace,
      autonomy: "full",
      mode: "accept-edits",
    },
    config,
    pool,
  );
  assert.equal(fullAllowAlways.ok, true);
  assert.equal(fullAllowAlways.response, "Approved via allow-always-1");

  // 5. Full autonomy + mode: "plan" still rejects permission requests
  const fullPlan = await runAgyViaAcp(
    {
      prompt: "permission-command:rm -rf tmp",
      workspace,
      autonomy: "full",
      mode: "plan",
    },
    config,
    pool,
  );
  assert.equal(fullPlan.ok, false);
  assert.equal(fullPlan.status, "PERMISSION_DENIED");

  // 6. Verify safe, sandbox, and full NEVER share the same worker PID
  const [safeInfo, sandboxInfo, fullInfo] = await Promise.all([
    runAgyViaAcp(
      { prompt: "inspect", workspace, autonomy: "safe" },
      config,
      pool,
    ),
    runAgyViaAcp(
      { prompt: "inspect", workspace, autonomy: "sandbox", mode: "auto" },
      config,
      pool,
    ),
    runAgyViaAcp(
      { prompt: "inspect", workspace, autonomy: "full", mode: "accept-edits" },
      config,
      pool,
    ),
  ]);
  const s1 = JSON.parse(safeInfo.response);
  const s2 = JSON.parse(sandboxInfo.response);
  const s3 = JSON.parse(fullInfo.response);
  assert.equal(new Set([s1.pid, s2.pid, s3.pid]).size, 3);
  assert.equal(s1.isSandbox, false);
  assert.equal(s1.isFull, false);
  assert.equal(s2.isSandbox, true);
  assert.equal(s2.isFull, false);
  assert.equal(s3.isSandbox, false);
  assert.equal(s3.isFull, true);
  assert.equal(s3.env.AGY_ORCH_MCP_GUARD, null);
  assert.equal(s1.env.AGY_ORCH_MCP_PERMISSION_BROKER, "acp");
  assert.equal(s2.env.AGY_ORCH_MCP_PERMISSION_BROKER, "acp");
  assert.equal(s3.env.AGY_ORCH_MCP_PERMISSION_BROKER, null);
});

test("runAgyViaAcp safe autonomy approves permission requests covered by permissions.allow", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeGitWorkspace(t);
  const config = makeConfig(tmp, workspace);
  writeFileSync(
    config.permissionSettingsPath,
    JSON.stringify({
      permissions: {
        allow: ["command(go)", "command(cd)", "command(git)"],
        deny: ["command(go clean)"],
      },
    }),
  );
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  const run = (prompt, extra = {}) =>
    runAgyViaAcp(
      { prompt, workspace, autonomy: "safe", mode: "accept-edits", ...extra },
      config,
      pool,
    );

  for (const cmd of [
    "go build ./...",
    "go -C alt-backend/app test ./...",
    "cd alt-backend/app && go vet ./...",
  ]) {
    const res = await run(`permission-command:${cmd}`);
    assert.equal(res.ok, true, `${cmd} should be approved`);
    assert.equal(res.response, "Approved via allow-once-1");
  }

  for (const cmd of [
    "rm -rf tmp",
    "go clean -modcache",
    "go build ./... > build.log",
    "cd app && rm -rf vendor",
    "git push origin main",
  ]) {
    const res = await run(`permission-command:${cmd}`);
    assert.equal(res.ok, false, `${cmd} should be rejected`);
    assert.equal(res.status, "PERMISSION_DENIED");
  }

  const planned = await run("permission-command:go build ./...", {
    mode: "plan",
  });
  assert.equal(planned.status, "PERMISSION_DENIED");

  const sandboxed = await run("permission-command:go build ./...", {
    autonomy: "sandbox",
    mode: "auto",
  });
  assert.equal(sandboxed.status, "PERMISSION_DENIED");
});

test("runAgyViaAcp enforces timeout with session/cancel notification, force-kills stuck workers, and respects AbortSignal", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeGitWorkspace(t);
  const traceFile = path.join(tmp, "trace.jsonl");
  const config = makeConfig(tmp, workspace, {
    acpEnv: { FAKE_ACP_TRACE_FILE: traceFile },
  });
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  // 1. Clean cancel via session/cancel notification (NO id)
  const timeoutRes = await runAgyViaAcp(
    {
      prompt: "slow:5000:dirty",
      workspace,
      timeoutSec: 0.15,
      cancelGraceMs: 1_000,
    },
    config,
    pool,
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.status, "TIMEOUT");
  assert.equal(timeoutRes.resumable, true);
  assert.ok(timeoutRes.conversationId);
  assert.match(timeoutRes.partialResponse ?? "", /partial before finish/);
  assert.ok(
    timeoutRes.workspaceChanges?.some((line) =>
      line.includes("timeout-change.txt"),
    ),
  );
  const traceLines = readFileSync(traceFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(
    traceLines.some(
      (entry) => entry.event === "cancel_notification" && entry.hadId === false,
    ),
  );

  // 2. Stuck worker ignoring session/cancel is killed after cancelGraceMs and evicted
  const stuckRes = await runAgyViaAcp(
    {
      prompt: "stuck-cancel",
      workspace,
      timeoutSec: 0.1,
      cancelGraceMs: 150,
    },
    config,
    pool,
  );
  assert.equal(stuckRes.ok, false);
  assert.equal(stuckRes.status, "TIMEOUT");
  assert.equal(stuckRes.resumable, true);
  assert.match(stuckRes.partialResponse ?? "", /partial stuck work/);
  assert.ok(
    stuckRes.workspaceChanges?.some((line) =>
      line.includes("stuck-change.txt"),
    ),
  );
  assert.equal(pool.stats().workerCount, 0);

  // Next turn spawns fresh worker cleanly
  const afterStuck = await runAgyViaAcp(
    { prompt: "echo:recovered", workspace },
    config,
    pool,
  );
  assert.equal(afterStuck.ok, true);
  assert.equal(afterStuck.response, "recovered");

  // 3. AbortSignal cancels in-flight turn
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 80);
  const canceledRes = await runAgyViaAcp(
    {
      prompt: "slow:5000",
      workspace,
      signal: controller.signal,
      cancelGraceMs: 500,
    },
    config,
    pool,
  );
  assert.equal(canceledRes.ok, false);
  assert.equal(canceledRes.status, "CANCELED");
});

test("AcpPool enforces maxConcurrent, FIFO queueing, queue timeouts, and case-insensitive conversationId lock", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const config = makeConfig(tmp, workspace, { maxConcurrent: 1 });
  const pool = makePool(tmp, { maxConcurrent: 1 });
  t.after(async () => {
    await pool.close();
  });

  // Prime a conversation ID so we can test duplicate lockKey.
  const seeded = await runAgyViaAcp(
    { prompt: "echo:seed", workspace },
    config,
    pool,
  );
  assert.equal(seeded.ok, true);
  const convId = seeded.conversationId;

  // Start a slow turn on convId occupying the sole slot.
  const slowTurn = runAgyViaAcp(
    { prompt: "slow:250", workspace, conversationId: convId },
    config,
    pool,
  );
  await delay(40);

  // Duplicate conversationId (different casing) MUST fail immediately with BUSY even with queueTimeoutMs!
  const dupLock = await runAgyViaAcp(
    {
      prompt: "echo:dup",
      workspace,
      conversationId: convId.toUpperCase(),
      queueTimeoutMs: 5_000,
    },
    config,
    pool,
  );
  assert.equal(dupLock.ok, false);
  assert.equal(dupLock.status, "BUSY");
  assert.match(dupLock.error ?? "", /already running/i);

  // Different conversation with queueTimeoutMs: 0 -> immediate BUSY
  const immediateBusy = await runAgyViaAcp(
    { prompt: "echo:nope", workspace, queueTimeoutMs: 0 },
    config,
    pool,
  );
  assert.equal(immediateBusy.ok, false);
  assert.equal(immediateBusy.status, "BUSY");
  assert.match(immediateBusy.error ?? "", /slots are in use/i);

  // Queued turn with short timeout expires with BUSY
  const shortQueue = runAgyViaAcp(
    { prompt: "echo:timeout-queue", workspace, queueTimeoutMs: 40 },
    config,
    pool,
  );

  // Queued turn with sufficient timeout waits in FIFO order and succeeds
  const positions = [];
  const queuedTurn = runAgyViaAcp(
    {
      prompt: "echo:queued-ok",
      workspace,
      queueTimeoutMs: 5_000,
      onQueued: (pos) => positions.push(pos),
    },
    config,
    pool,
  );

  // Queued turn aborted via AbortSignal cancels cleanly
  const abortCtrl = new AbortController();
  const abortedQueued = runAgyViaAcp(
    {
      prompt: "echo:abort-queue",
      workspace,
      queueTimeoutMs: 5_000,
      signal: abortCtrl.signal,
    },
    config,
    pool,
  );
  await delay(10);
  abortCtrl.abort();

  const [slowRes, shortRes, queuedRes, abortedRes] = await Promise.all([
    slowTurn,
    shortQueue,
    queuedTurn,
    abortedQueued,
  ]);
  assert.equal(slowRes.ok, true);
  assert.equal(shortRes.ok, false);
  assert.equal(shortRes.status, "BUSY");
  assert.equal(queuedRes.ok, true);
  assert.equal(queuedRes.response, "queued-ok");
  assert.ok((queuedRes.queueWaitSeconds ?? 0) > 0);
  assert.ok(positions.length >= 1);
  assert.equal(abortedRes.ok, false);
  assert.equal(abortedRes.status, "CANCELED");
});

test("AcpPool recovers cleanly from mid-turn and between-turn worker crashes", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const config = makeConfig(tmp, workspace);
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  // Mid-turn crash -> clean ERROR with stderr, dead worker evicted
  const midCrash = await runAgyViaAcp(
    { prompt: "crash-mid-turn", workspace },
    config,
    pool,
  );
  assert.equal(midCrash.ok, false);
  assert.equal(midCrash.status, "ERROR");
  assert.match(midCrash.stderr ?? "", /simulated language server panic/);
  assert.equal(pool.stats().workerCount, 0);

  // Next turn spawns a fresh worker and succeeds
  const okAfterMid = await runAgyViaAcp(
    { prompt: "crash-after-turn", workspace },
    config,
    pool,
  );
  assert.equal(okAfterMid.ok, true);
  assert.equal(okAfterMid.response, "completed before crash");

  // Wait for post-turn crash to happen and get reaped from pool
  await delay(120);
  assert.equal(pool.stats().workerCount, 0);

  const okAfterPost = await runAgyViaAcp(
    { prompt: "echo:fresh-again", workspace },
    config,
    pool,
  );
  assert.equal(okAfterPost.ok, true);
  assert.equal(okAfterPost.response, "fresh-again");
});

test("AcpPool evicts idle sessions via session/close, shuts down idle workers, and handles graceful/forced close", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const traceFile = path.join(tmp, "idle-trace.jsonl");
  const config = makeConfig(tmp, workspace, {
    acpEnv: { FAKE_ACP_TRACE_FILE: traceFile },
  });
  const pool = makePool(tmp, {
    idleTimeoutMs: 120,
    sweepIntervalMs: 40,
    closeGraceMs: 250,
  });
  t.after(async () => {
    await pool.close();
  });

  const res = await runAgyViaAcp(
    { prompt: "echo:idle-test", workspace },
    config,
    pool,
  );
  assert.equal(res.ok, true);
  assert.equal(pool.stats().workerCount, 1);
  assert.equal(pool.stats().warmSessionCount, 1);

  // Wait for idle sweep to close session and shut down idle worker.
  await delay(320);
  assert.equal(pool.stats().warmSessionCount, 0);
  assert.equal(pool.stats().workerCount, 0);

  const traces = readFileSync(traceFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(traces.some((e) => e.msg?.method === "session/close"));
  assert.ok(traces.some((e) => e.event === "stdin_eof"));

  // Verify forced SIGTERM/SIGKILL fallback + temp env cleanup on pool.close()
  const configIgnoreEof = makeConfig(tmp, workspace, {
    envIsolation: "full",
    envRoot: path.join(tmp, "outside-env"),
    cacheRoot: path.join(tmp, "outside-cache"),
    acpEnv: {
      FAKE_ACP_IGNORE_EOF: "1",
      FAKE_ACP_IGNORE_SIGTERM: "1",
    },
  });
  const pool2 = makePool(tmp, { closeGraceMs: 120 });
  const sandboxTurn = await runAgyViaAcp(
    { prompt: "inspect", workspace, autonomy: "sandbox", mode: "auto" },
    configIgnoreEof,
    pool2,
  );
  assert.equal(sandboxTurn.ok, true);
  const sandboxInfo = JSON.parse(sandboxTurn.response);
  // Sandbox isolation should have redirected GOBIN under our secure acp temp base.
  assert.ok(sandboxInfo.env.GOBIN?.includes("agy-orch-acp-"));
  const createdWorkerEnvDir = path.dirname(path.dirname(sandboxInfo.env.GOBIN));
  assert.equal(existsSync(createdWorkerEnvDir), true);

  await pool2.close();
  assert.equal(pool2.stats().closed, true);
  assert.equal(pool2.stats().workerCount, 0);
  assert.equal(existsSync(createdWorkerEnvDir), false);
});

test("runAgyViaAcp saves artifacts and formats digest output with ArtifactStore", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const storageDir = path.join(tmp, "artifacts");
  const store = new ArtifactStore(workspace, storageDir);
  const config = makeConfig(tmp, workspace);
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  const res = await runAgyViaAcp(
    {
      prompt: "echo:hello digest world",
      workspace,
      returnMode: "digest",
      store,
    },
    config,
    pool,
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, "SUCCESS");
  assert.ok(res.runId);
  assert.ok(res.recoveryPointer);
  assert.equal(res.artifacts?.length, 2);

  const digest = JSON.parse(res.response);
  assert.equal(digest.schema_version, "1");
  assert.equal(digest.status, "succeeded");
  assert.equal(digest.summary, "hello digest world");
  assert.equal(digest.run_id, res.runId);
});

test("runAgyViaAcp returns SPAWN_ERROR when binary does not exist", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const config = makeConfig(tmp, workspace, {
    bin: path.join(tmp, "definitely-missing-agy-binary"),
  });
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  const res = await runAgyViaAcp(
    { prompt: "echo:hi", workspace },
    config,
    pool,
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, "SPAWN_ERROR");
  assert.match(res.error ?? "", /Could not start/i);
});

test("AcpPool multiplexes concurrent sessions on one pooled worker with zero cross-talk", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const config = makeConfig(tmp, workspace, { maxConcurrent: 4 });
  const pool = makePool(tmp, { maxConcurrent: 4 });
  t.after(async () => {
    await pool.close();
  });

  const [r1, r2, r3] = await Promise.all([
    runAgyViaAcp({ prompt: "echo:alpha-stream", workspace }, config, pool),
    runAgyViaAcp({ prompt: "tools", workspace }, config, pool),
    runAgyViaAcp(
      { prompt: "permission-command:ls -la", workspace },
      config,
      pool,
    ),
  ]);

  assert.equal(pool.stats().workerCount, 1);
  assert.equal(pool.stats().warmSessionCount, 3);
  assert.equal(r1.ok, true);
  assert.equal(r1.response, "alpha-stream");
  assert.equal(r1.verifiedOutputs, undefined);

  assert.equal(r2.ok, true);
  assert.equal(r2.response, "Tools finished");
  assert.equal(r2.verifiedOutputs?.length, 2);

  assert.equal(r3.ok, false);
  assert.equal(r3.status, "PERMISSION_DENIED");
  assert.deepEqual(r3.deniedCommands, ["ls -la"]);
  assert.equal(
    new Set([r1.conversationId, r2.conversationId, r3.conversationId]).size,
    3,
  );
});

test("AcpPool starts each worker in its session workspace, never the default workspace", async (t) => {
  const tmp = makeTempDir(t);
  const defaultWorkspace = makeGitWorkspace(t, "agy-acp-default-");
  const other = makeGitWorkspace(t, "agy-acp-other-");
  const config = makeConfig(tmp, defaultWorkspace);
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  const [inOther, alsoInOther] = await Promise.all([
    runAgyViaAcp({ prompt: "inspect", workspace: other }, config, pool),
    runAgyViaAcp({ prompt: "inspect", workspace: other }, config, pool),
  ]);
  assert.equal(
    JSON.parse(alsoInOther.response).pid,
    JSON.parse(inOther.response).pid,
  );
  const inDefault = await runAgyViaAcp(
    { prompt: "inspect", workspace: defaultWorkspace },
    config,
    pool,
  );
  assert.equal(inOther.ok, true);
  assert.equal(inDefault.ok, true);
  const otherInfo = JSON.parse(inOther.response);
  const defaultInfo = JSON.parse(inDefault.response);
  assert.equal(otherInfo.processCwd, realpathSync(other));
  assert.equal(otherInfo.session.cwd, path.resolve(other));
  assert.equal(defaultInfo.processCwd, realpathSync(defaultWorkspace));
  assert.notEqual(otherInfo.pid, defaultInfo.pid);
  assert.equal(pool.stats().workerCount, 2);

  const continued = await runAgyViaAcp(
    {
      prompt: "inspect",
      workspace: other,
      conversationId: inOther.conversationId,
    },
    config,
    pool,
  );
  assert.equal(continued.ok, true);
  assert.equal(JSON.parse(continued.response).pid, otherInfo.pid);
});

test("AcpPool retires the least recently used idle worker instead of keeping one per workspace", async (t) => {
  const tmp = makeTempDir(t);
  const first = makeGitWorkspace(t, "agy-acp-first-");
  const second = makeGitWorkspace(t, "agy-acp-second-");
  const third = makeGitWorkspace(t, "agy-acp-third-");
  const config = makeConfig(tmp, first, { maxConcurrent: 2 });
  const pool = makePool(tmp, { maxConcurrent: 2 });
  t.after(async () => {
    await pool.close();
  });

  for (const workspace of [first, second, third]) {
    const result = await runAgyViaAcp(
      { prompt: "inspect", workspace },
      config,
      pool,
    );
    assert.equal(result.ok, true);
    assert.equal(
      JSON.parse(result.response).processCwd,
      realpathSync(workspace),
    );
    assert.ok(pool.stats().workerCount <= 2);
  }
  assert.equal(pool.stats().workerCount, 2);
  assert.equal(pool.stats().warmSessionCount, 2);
});

test("runAgyViaAcp emits preflightWarnings on non-full turns, omits on full, and triggers onProgress", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const config = makeConfig(tmp, workspace, { allowFullAutonomy: true });
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  const progressMessages = [];
  const safeRes = await runAgyViaAcp(
    {
      prompt: "echo:check `git push origin main`",
      workspace,
      autonomy: "safe",
      onProgress: (msg) => progressMessages.push(msg),
    },
    config,
    pool,
  );
  assert.equal(safeRes.ok, true);
  assert.ok(progressMessages.length >= 1);
  assert.ok(
    safeRes.preflightWarnings?.some((w) => /guard hook is missing/i.test(w)),
  );
  assert.ok(safeRes.preflightWarnings?.some((w) => /git push/i.test(w)));

  const fullRes = await runAgyViaAcp(
    {
      prompt: "echo:check `git push origin main`",
      workspace,
      autonomy: "full",
      mode: "accept-edits",
    },
    config,
    pool,
  );
  assert.equal(fullRes.ok, true);
  assert.equal(fullRes.preflightWarnings, undefined);
});

test("AcpLedger detects split mid-turn executor error, background tasks, full output paths, and hook denials", () => {
  const ledger = new AcpLedger();
  ledger.pushUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Started analyzing...\n" },
  });
  ledger.pushUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "⚠ agent " },
  });
  ledger.pushUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "executor error: upstream 503" },
  });
  assert.match(ledger.executorError() ?? "", /upstream 503/);

  const toolLedger = new AcpLedger();
  toolLedger.pushUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "bg-1",
    kind: "execute",
    status: "completed",
    rawInput: { command: "pnpm dev" },
    rawOutput: "Tool is running as a background task with task id: task_99\n",
  });
  toolLedger.pushUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "big-1",
    kind: "execute",
    status: "completed",
    rawInput: { command: "pnpm test" },
    rawOutput:
      "Command exited with code 0.\nSee full output in a file at file:///tmp/out.log.\n\nCommand output:\nok\n",
  });
  toolLedger.pushUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "hook-1",
    kind: "execute",
    status: "failed",
    rawInput: { CommandLine: "git push origin main" },
    rawOutput: { error: "denied by pre-tool hook" },
  });

  const cmds = toolLedger.commands();
  assert.equal(cmds.length, 3);
  assert.equal(cmds[0].status, "background");
  assert.equal(cmds[0].background_task_id, "task_99");
  assert.equal(cmds[1].status, "completed");
  assert.equal(cmds[1].full_output_path, "/tmp/out.log");
  assert.equal(cmds[2].status, "denied");
  assert.equal(toolLedger.hasDenials(), true);
  assert.deepEqual(toolLedger.deniedCommands(), ["git push origin main"]);
});

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err?.code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen >= 0) {
        const state = stat.slice(closeParen + 2, closeParen + 3);
        if (state === "Z") return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

test("AcpPool process-group teardown kills detached grandchildren on close", async (t) => {
  if (process.platform === "win32") return;
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const pidFile = path.join(tmp, "grandchild.pid");
  const config = makeConfig(tmp, workspace, {
    acpEnv: {
      FAKE_ACP_GRANDCHILD_PID_FILE: pidFile,
      FAKE_ACP_IGNORE_EOF: "1",
    },
  });
  const pool = makePool(tmp, { closeGraceMs: 100 });
  t.after(async () => {
    await pool.close();
  });

  const res = await runAgyViaAcp(
    { prompt: "spawn-grandchild", workspace },
    config,
    pool,
  );
  assert.equal(res.ok, true);
  const grandchildPid = Number.parseInt(
    readFileSync(pidFile, "utf8").trim(),
    10,
  );
  assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0);
  assert.equal(isProcessAlive(grandchildPid), true);

  await pool.close();

  const deadline = Date.now() + 1_000;
  while (isProcessAlive(grandchildPid) && Date.now() < deadline) {
    await delay(25);
  }
  assert.equal(
    isProcessAlive(grandchildPid),
    false,
    `Expected grandchild PID ${grandchildPid} to be terminated`,
  );
});

function createDualModeFixture(dir) {
  const wrapperPath = path.join(dir, "dual-agy.mjs");
  const script = `#!/usr/bin/env node
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
const target = args[0] === "acp" ? ${JSON.stringify(FAKE_ACP_BIN)} : ${JSON.stringify(FAKE_CLI_BIN)};
const child = spawn(process.execPath, [target, ...args], { stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
`;
  writeFileSync(wrapperPath, script, { mode: 0o755 });
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

test("runAgy routes AGY_MCP_TRANSPORT=acp through AcpPool and falls back to -p for structured handoff, slash prompts, and missing guard", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-e2e-ws-");
  const dualBin = createDualModeFixture(tmp);
  const prevHome = process.env.HOME;
  process.env.HOME = tmp;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  });

  const config = loadConfig({
    AGY_MCP_BIN: dualBin,
    AGY_MCP_DEFAULT_WORKSPACE: workspace,
    AGY_MCP_TRANSPORT: "acp",
    AGY_MCP_GUARD: "off",
    AGY_MCP_ENV_ISOLATION: "off",
    XDG_STATE_HOME: tmp,
  });
  const runner = new ProcessRunner(4);
  const pool = new AcpPool({ maxConcurrent: 4, idleTimeoutMs: 60_000 });
  t.after(async () => {
    await pool.close();
    await runner.close();
  });

  // 1. Standard turn uses persistent ACP worker
  const turn1 = await runAgy(
    { prompt: "inspect", workspace },
    config,
    runner,
    pool,
  );
  assert.equal(turn1.ok, true);
  assert.ok(turn1.conversationId);
  const info1 = JSON.parse(turn1.response);
  assert.equal(pool.stats().workerCount, 1);

  // 2. Continuation reuses the same warm ACP session & worker PID (even with uppercase UUID)
  const turn2 = await runAgy(
    {
      prompt: "inspect",
      workspace,
      conversationId: turn1.conversationId.toUpperCase(),
      mode: "accept-edits",
    },
    config,
    runner,
    pool,
  );
  assert.equal(turn2.ok, true);
  const info2 = JSON.parse(turn2.response);
  assert.equal(info2.pid, info1.pid);
  assert.equal(info2.session.mode, "accept-edits");

  // 3. Leading slash prompt falls back to -p CLI transport
  const slashTurn = await runAgy(
    { prompt: "/help explain", workspace },
    config,
    runner,
    pool,
  );
  assert.equal(slashTurn.ok, true);
  const slashCliPayload = JSON.parse(slashTurn.response);
  assert.ok(Array.isArray(slashCliPayload.argv));
  assert.ok(slashCliPayload.argv.includes("--disable-slash-commands"));

  // 4. structuredHandoff falls back to -p CLI transport with --json-schema
  const structuredTurn = await runAgy(
    {
      prompt: "inspect structured",
      workspace,
      structuredHandoff: true,
    },
    config,
    runner,
    pool,
  );
  assert.equal(structuredTurn.ok, true);
  const structuredCliPayload = JSON.parse(structuredTurn.response);
  assert.ok(Array.isArray(structuredCliPayload.argv));
  assert.ok(structuredCliPayload.argv.includes("--json-schema"));

  // 5. Missing guard hook when AGY_MCP_GUARD=on falls back to -p (--settings fixed deny parity)
  const guardOnConfig = loadConfig({
    AGY_MCP_BIN: dualBin,
    AGY_MCP_DEFAULT_WORKSPACE: workspace,
    AGY_MCP_TRANSPORT: "acp",
    AGY_MCP_GUARD: "on",
    AGY_MCP_ENV_ISOLATION: "off",
    XDG_STATE_HOME: tmp,
  });
  const guardFallbackTurn = await runAgy(
    { prompt: "inspect guard fallback", workspace },
    guardOnConfig,
    runner,
    pool,
  );
  assert.equal(guardFallbackTurn.ok, true);
  const guardCliPayload = JSON.parse(guardFallbackTurn.response);
  assert.ok(Array.isArray(guardCliPayload.argv));
  assert.ok(guardCliPayload.argv.includes("--settings"));
});

test("MCP stdio server runs antigravity_run/continue over persistent ACP transport and falls back on structured return_mode", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-mcp-acp-ws-");
  const dualBin = createDualModeFixture(tmp);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...process.env,
      HOME: tmp,
      XDG_STATE_HOME: tmp,
      AGY_MCP_BIN: dualBin,
      AGY_MCP_DEFAULT_WORKSPACE: workspace,
      AGY_MCP_ALLOWED_ROOT: workspace,
      AGY_MCP_TRANSPORT: "acp",
      AGY_MCP_GUARD: "off",
      AGY_MCP_ENV_ISOLATION: "off",
      AGY_MCP_TASKS: "off",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "acp-e2e-client", version: "1.0.0" });
  t.after(async () => {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  });
  await client.connect(transport);

  const run1 = await client.callTool({
    name: "antigravity_run",
    arguments: { prompt: "inspect", workspace, mode: "plan" },
  });
  assert.equal(run1.isError, false);
  const sc1 = run1.structuredContent;
  assert.equal(sc1.status, "SUCCESS");
  assert.ok(sc1.conversation_id);
  const parsed1 = JSON.parse(sc1.response);

  const run2 = await client.callTool({
    name: "antigravity_continue",
    arguments: {
      prompt: "inspect",
      workspace,
      conversation_id: sc1.conversation_id,
      mode: "accept-edits",
    },
  });
  assert.equal(run2.isError, false);
  const sc2 = run2.structuredContent;
  assert.equal(sc2.status, "SUCCESS");
  const parsed2 = JSON.parse(sc2.response);
  assert.equal(parsed2.pid, parsed1.pid);
  assert.equal(parsed2.session.mode, "accept-edits");

  const fallbackRun = await client.callTool({
    name: "antigravity_run",
    arguments: {
      prompt: "structured fallback check",
      workspace,
      return_mode: "structured",
    },
  });
  assert.equal(fallbackRun.isError, false);
  const sc3 = fallbackRun.structuredContent;
  const parsed3 = JSON.parse(sc3.response);
  assert.ok(Array.isArray(parsed3.argv));
  assert.ok(parsed3.argv.includes("--json-schema"));
});

test("runAgyViaAcp resets thought_level when follow-up omits effort, rejects remote mutations in full autonomy, and fails fast with OUTPUT_LIMIT on oversized frames", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-review-ws-");
  const config = makeConfig(tmp, workspace, { allowFullAutonomy: true });
  const pool = makePool(tmp, { maxLineBytes: 4096 });
  t.after(async () => {
    await pool.close();
  });

  // 1. Warm session effort reset when follow-up omits effort
  const turn1 = await runAgyViaAcp(
    {
      prompt: "inspect",
      workspace,
      model: "gemini-4-neon-high",
      effort: "low",
    },
    config,
    pool,
  );
  assert.equal(turn1.ok, true);
  const info1 = JSON.parse(turn1.response);
  assert.equal(info1.session.effort, "low");

  const turn2 = await runAgyViaAcp(
    {
      prompt: "inspect",
      workspace,
      conversationId: turn1.conversationId.toUpperCase(),
      model: "gemini-4-neon-high",
    },
    config,
    pool,
  );
  assert.equal(turn2.ok, true);
  const info2 = JSON.parse(turn2.response);
  assert.equal(info2.pid, info1.pid);
  assert.equal(info2.session.effort, "high");

  // 2. Remote mutation rejected even under full autonomy permission callback
  const remoteRes = await runAgyViaAcp(
    {
      prompt: "permission-command:git push origin main",
      workspace,
      autonomy: "full",
      mode: "accept-edits",
    },
    config,
    pool,
  );
  assert.equal(remoteRes.ok, false);
  assert.equal(remoteRes.status, "PERMISSION_DENIED");
  assert.deepEqual(remoteRes.deniedCommands, ["git push origin main"]);

  // 3. Oversized NDJSON frame fails fast with OUTPUT_LIMIT and evicts worker
  const bigRes = await runAgyViaAcp(
    {
      prompt: `echo:${"x".repeat(8192)}`,
      workspace,
    },
    config,
    pool,
  );
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.status, "OUTPUT_LIMIT");
  assert.match(bigRes.error ?? "", /max line limit/i);
});

test("pruneOrphanAcpTempDirs and pruneEnvRoots preserve live-PID ACP dirs and clean dead-PID orphans", async (t) => {
  const tmp = makeTempDir(t);
  const acpBase = resolveAcpTempBase(tmp);
  const acpEnv = path.join(acpBase, "env");
  const acpLogs = path.join(acpBase, "logs");
  mkdirSync(acpEnv, { recursive: true, mode: 0o700 });
  mkdirSync(acpLogs, { recursive: true, mode: 0o700 });

  const deadPid = 999_999;
  const liveDir = path.join(acpEnv, `acp-${process.pid}-pool1-abc`);
  const deadDir = path.join(acpEnv, `acp-${deadPid}-pool1-def`);
  const liveLog = path.join(acpLogs, `acp-${process.pid}-1.log`);
  const deadLog = path.join(acpLogs, `acp-${deadPid}-1.log`);
  mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  mkdirSync(deadDir, { recursive: true, mode: 0o700 });
  writeFileSync(liveLog, "live\n");
  writeFileSync(deadLog, "dead\n");

  pruneOrphanAcpTempDirs(tmp);
  assert.equal(existsSync(liveDir), true);
  assert.equal(existsSync(deadDir), false);
  assert.equal(existsSync(liveLog), true);
  assert.equal(existsSync(deadLog), false);

  // Also verify pruneEnvRoots skips live-PID acp-* dirs even when old
  const envRoot = path.join(tmp, "state-env");
  const oldLiveAcp = path.join(envRoot, `acp-${process.pid}-live-1`);
  const oldDeadAcp = path.join(envRoot, `acp-${deadPid}-dead-1`);
  mkdirSync(oldLiveAcp, { recursive: true, mode: 0o700 });
  mkdirSync(oldDeadAcp, { recursive: true, mode: 0o700 });
  const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
  utimesSync(oldLiveAcp, twoHoursAgo, twoHoursAgo);
  utimesSync(oldDeadAcp, twoHoursAgo, twoHoursAgo);

  await pruneEnvRoots(envRoot, { maxAgeMs: 60_000 });
  assert.equal(existsSync(oldLiveAcp), true);
  assert.equal(existsSync(oldDeadAcp), false);
});

test("AcpClient strips host session env vars while preserving unrelated vars and explicit env overrides", async (t) => {
  const hostVars = {
    CLAUDECODE: "1",
    CLAUDE_PROJECT_DIR: "/host/project",
    CLAUDE_ENV_FILE: "/tmp/claude-env",
    CLAUDE_CODE_SESSION_ID: "session-acp",
    CLAUDE_CODE_MESSAGING_TOKEN: "secret-token",
  };
  const previous = new Map();
  for (const [key, value] of Object.entries(hostVars)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-env-");
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const config = makeConfig(tmp, workspace);
  const defaultRes = await runAgyViaAcp(
    { prompt: "inspect-env", workspace },
    config,
    pool,
  );
  assert.equal(defaultRes.ok, true);
  const childEnv = JSON.parse(defaultRes.response);
  for (const key of Object.keys(hostVars)) {
    assert.equal(key in childEnv, false, key);
  }
  assert.equal(childEnv.PATH, process.env.PATH);
  assert.equal(childEnv.HOME, process.env.HOME);
  assert.equal(childEnv.NO_COLOR, "1");

  const overrideRes = await runAgyViaAcp(
    { prompt: "inspect-env", workspace },
    makeConfig(tmp, workspace, {
      acpEnv: { CLAUDE_PROJECT_DIR: "/explicit/acp-workspace" },
    }),
    pool,
  );
  assert.equal(overrideRes.ok, true);
  const overrideEnv = JSON.parse(overrideRes.response);
  assert.equal(overrideEnv.CLAUDE_PROJECT_DIR, "/explicit/acp-workspace");
  assert.equal("CLAUDECODE" in overrideEnv, false);
  assert.equal("CLAUDE_CODE_SESSION_ID" in overrideEnv, false);
  assert.equal(overrideEnv.NO_COLOR, "1");
});

test("runAgyViaAcp never reports a turn that stopped early as SUCCESS", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeGitWorkspace(t);
  const config = makeConfig(tmp, workspace);
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });
  const run = (prompt) =>
    runAgyViaAcp({ prompt, workspace }, config, pool, undefined);

  for (const reason of ["max_tokens", "max_turn_requests"]) {
    const result = await run(`stop:${reason}`);
    assert.equal(result.ok, false);
    assert.equal(result.status, "ERROR");
    assert.match(result.error ?? "", new RegExp(`\\b${reason}\\b`));
    assert.equal(result.resumable, true);
    assert.ok(result.conversationId);
    assert.equal(result.partialResponse, "partial answer");
  }

  const unknown = await run("stop:brand_new_reason");
  assert.equal(unknown.status, "ERROR");
  assert.match(unknown.error ?? "", /session\/prompt.*stopReason/);

  const finished = await run("stop:end_turn");
  assert.equal(finished.status, "SUCCESS");
  assert.equal(finished.resumable, undefined);
});

test("runAgyViaAcp explains malformed worker replies", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeTempDir(t, "agy-acp-ws-");
  const config = makeConfig(tmp, workspace);
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
  });

  const nullResult = await runAgyViaAcp(
    { prompt: "null-result", workspace },
    config,
    pool,
  );
  assert.equal(nullResult.status, "ERROR");
  assert.match(nullResult.error ?? "", /invalid session\/prompt result/);

  const stringError = await runAgyViaAcp(
    { prompt: "string-error", workspace },
    config,
    pool,
  );
  assert.equal(stringError.status, "ERROR");
  assert.match(stringError.error ?? "", /backend quota exceeded/);

  for (const raw of ["null", "{}", '{"sessionId":123}']) {
    const client = new AcpClient({
      bin: FAKE_ACP_BIN,
      cwd: workspace,
      autonomy: "safe",
      tempBaseDir: tmp,
      env: { FAKE_ACP_SESSION_NEW_RESULT: raw },
    });
    await client.connect();
    await assert.rejects(
      () => client.sessionNew({ cwd: workspace }),
      /invalid session\/new result/,
    );
    await client.close();
  }
});

test("A batch worker resumes an ACP turn that stopped at max_tokens", async (t) => {
  const tmp = makeTempDir(t);
  const workspace = makeGitWorkspace(t);
  const config = {
    ...loadConfig({
      AGY_MCP_BIN: createDualModeFixture(tmp),
      AGY_MCP_DEFAULT_WORKSPACE: workspace,
      AGY_MCP_TRANSPORT: "acp",
      AGY_MCP_GUARD: "off",
      AGY_MCP_ENV_ISOLATION: "off",
      XDG_STATE_HOME: tmp,
    }),
  };
  const runner = new ProcessRunner(2);
  const pool = makePool(tmp);
  t.after(async () => {
    await pool.close();
    await runner.close();
  });
  const worker = createAntigravityWorker(config, { runner, acpPool: pool });
  const request = {
    task: {
      id: "t",
      objective: "STOP_MAX_TOKENS_ONCE",
      scope: { include: ["src/**"] },
      owns: ["src/a.txt"],
    },
    workspace,
    runId: "run_x",
    traceId: "tr_x",
    attemptId: "att_x",
    tier: "fast",
    timeoutMs: 60_000,
  };

  let resumes = 0;
  const resumed = await worker.execute({
    ...request,
    resume: { consume: () => ++resumes === 1 },
  });
  assert.equal(resumed.status, "succeeded");
  assert.equal(resumed.turns, 2);
  assert.match(resumed.stdout, /stopped before it finished/);

  const exhausted = await worker.execute({
    ...request,
    resume: { consume: () => false },
  });
  assert.equal(exhausted.status, "failed");
  assert.notEqual(exhausted.failureClass, "WORKER_TIMEOUT");
  assert.match(exhausted.message ?? "", /max_tokens/);
});
