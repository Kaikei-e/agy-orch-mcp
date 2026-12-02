import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  MAX_TURN_SECONDS,
  buildArgs,
  parseAgyOutput,
  runAgy,
} from "../dist/agy.js";
import { loadConfig, resolveWorkspace } from "../dist/config.js";
import { sessionSettingsJson } from "../dist/guard.js";
import { HANDOFF_JSON_SCHEMA } from "../dist/handoff-schema.js";
import { sandboxTempBasePath } from "../dist/isolation.js";
import { toToolResult } from "../dist/result.js";

test("configuration validates numeric limits and booleans", () => {
  for (const value of ["", "NaN", "Infinity", "-1", "10.2", "1000001"]) {
    assert.throws(
      () => loadConfig({ AGY_MCP_MAX_OUTPUT_CHARS: value }),
      /integer/,
    );
  }
  assert.throws(
    () => loadConfig({ AGY_MCP_ALLOW_FULL_AUTONOMY: "yes" }),
    /true or false/,
  );
  assert.throws(() => loadConfig({ AGY_MCP_BIN: "" }), /executable/);
  assert.throws(() => loadConfig({ AGY_MCP_BIN: " agy" }), /executable/);
  assert.throws(
    () => loadConfig({ AGY_MCP_DEFAULT_WORKSPACE: "" }),
    /must not be blank/,
  );
  assert.throws(
    () => loadConfig({ AGY_MCP_ALLOWED_ROOT: "   " }),
    /must not be blank/,
  );
  assert.equal(loadConfig({}).allowFullAutonomy, false);
  for (const value of ["0", "-5", "1.5", "1000000001"]) {
    assert.throws(
      () => loadConfig({ AGY_MCP_CONTEXT_ROTATE_TOKENS: value }),
      /AGY_MCP_CONTEXT_ROTATE_TOKENS must be an integer/,
    );
  }
  assert.equal(loadConfig({}).contextRotateTokens, 2_000_000);
});

test("configuration validates AGY_MCP_DEFAULT_MODEL", () => {
  assert.throws(
    () => loadConfig({ AGY_MCP_DEFAULT_MODEL: "" }),
    /must be between/,
  );
  assert.throws(
    () => loadConfig({ AGY_MCP_DEFAULT_MODEL: "a".repeat(201) }),
    /must be between/,
  );
  for (const bad of [
    "test\0model",
    "test model",
    "test\tmodel",
    "test\nmodel",
    "test\rmodel",
    "-test-model",
  ]) {
    assert.throws(
      () => loadConfig({ AGY_MCP_DEFAULT_MODEL: bad }),
      /must not contain whitespace, NUL, or start with a dash/,
    );
  }
  assert.equal(loadConfig({}).defaultModel, "gemini-4-neon-high");
  assert.equal(loadConfig({}).reasoningModel, "gemini-4-neon-xhigh");
  assert.equal(loadConfig({}).subagentModel, "gemini-4-hydrogen-high");
  assert.equal(loadConfig({}).fastModel, "gemini-4-hydrogen-high");
  assert.equal(
    loadConfig({ AGY_MCP_DEFAULT_MODEL: "test-model" }).defaultModel,
    "test-model",
  );
  assert.equal(
    loadConfig({ AGY_MCP_DEFAULT_MODEL: "a".repeat(200) }).defaultModel,
    "a".repeat(200),
  );
});

test("parallelism defaults to eight and accepts only bounded positive integers", () => {
  assert.equal(loadConfig({}).maxConcurrent, 8);
  for (const value of ["1", "2", "32"])
    assert.equal(
      loadConfig({ AGY_MCP_MAX_CONCURRENT: value }).maxConcurrent,
      Number(value),
    );
  for (const value of ["", "0", "-1", "1.5", "NaN", "Infinity", "33", " 2"])
    assert.throws(
      () => loadConfig({ AGY_MCP_MAX_CONCURRENT: value }),
      /AGY_MCP_MAX_CONCURRENT must be an integer between 1 and 32/,
    );
});

test("canonical paths reject traversal, sibling prefixes and escaping symlinks", (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-paths-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "root");
  const outside = path.join(temp, "root-other");
  mkdirSync(root);
  mkdirSync(outside);
  mkdirSync(path.join(root, "..valid"));
  symlinkSync(outside, path.join(root, "escape"), "dir");
  const canonicalRoot = realpathSync(root);
  const canonicalValid = realpathSync(path.join(root, "..valid"));
  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: root,
    AGY_MCP_ALLOWED_ROOT: root,
  });
  assert.equal(resolveWorkspace(root, config), canonicalRoot);
  assert.equal(
    resolveWorkspace(path.join(root, "..valid"), config),
    canonicalValid,
  );
  for (const dir of [outside, path.join(root, "escape"), temp])
    assert.throws(() => resolveWorkspace(dir, config), /outside/);
  assert.throws(() => resolveWorkspace("relative", config), /absolute/);
  assert.throws(
    () =>
      loadConfig({
        AGY_MCP_DEFAULT_WORKSPACE: outside,
        AGY_MCP_ALLOWED_ROOT: root,
      }),
    /outside/,
  );
  assert.throws(
    () => loadConfig({ AGY_MCP_ALLOWED_ROOT: path.join(temp, "missing") }),
    /directory/,
  );
});

test("argv keeps prompts literal and permission bypass opt-in", () => {
  assert.equal(MAX_TURN_SECONDS, 900);
  const options = {
    prompt: '/skill; $(touch bad) `echo no` "quoted"\nnext',
    workspace: "/tmp/space dir",
  };
  const args = buildArgs(options);
  assert.equal(args[1], options.prompt);
  assert.ok(args.includes("--disable-slash-commands"));
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  assert.equal(args[args.indexOf("--mode") + 1], "plan");
  assert.equal(args[args.indexOf("--print-timeout") + 1], "900s");
  assert.equal(args[args.indexOf("--settings") + 1], sessionSettingsJson());
  assert.ok(!args.includes("--json-schema"));

  const capped = buildArgs({
    ...options,
    timeoutSec: 1800,
    structuredHandoff: true,
  });
  assert.equal(capped[capped.indexOf("--print-timeout") + 1], "900s");
  assert.equal(
    capped[capped.indexOf("--json-schema") + 1],
    JSON.stringify(HANDOFF_JSON_SCHEMA),
  );

  const continued = buildArgs({
    ...options,
    conversationId: "test-id",
    autonomy: "sandbox",
    model: "test-model",
    effort: "high",
    timeoutSec: 42,
  });
  assert.ok(continued.includes("--conversation"));
  assert.ok(!continued.includes("--continue"));
  assert.ok(continued.includes("--sandbox"));
  assert.ok(continued.includes("42s"));
  assert.equal(
    continued[continued.indexOf("--settings") + 1],
    sessionSettingsJson(),
  );

  const fullArgs = buildArgs({ ...options, autonomy: "full" });
  assert.ok(fullArgs.includes("--dangerously-skip-permissions"));
  assert.ok(!fullArgs.includes("--settings"));

  const autoXhigh = buildArgs({
    ...options,
    mode: "auto",
    effort: "xhigh",
  });
  assert.equal(autoXhigh[autoXhigh.indexOf("--mode") + 1], "auto");
  assert.equal(autoXhigh[autoXhigh.indexOf("--effort") + 1], "xhigh");

  const maxEffort = buildArgs({
    ...options,
    effort: "max",
  });
  assert.equal(maxEffort[maxEffort.indexOf("--effort") + 1], "max");
});

test("parsing supports direct JSON and stream results with trailing logs", () => {
  const result = {
    status: "SUCCESS",
    response: "日本語\nresponse",
    conversation_id: "id",
    duration_seconds: 2,
    usage: { total_tokens: 5 },
  };
  assert.equal(
    parseAgyOutput(JSON.stringify(result, null, 2)).response,
    result.response,
  );
  const stream = [
    "diagnostic",
    JSON.stringify({ event: "init", conversation_id: "init-id" }),
    JSON.stringify({ event: "result", result }),
    JSON.stringify({ event: "log", message: "end" }),
  ].join("\n");
  const parsed = parseAgyOutput(stream);
  assert.equal(parsed.conversationId, "id");
  assert.equal(parsed.response, result.response);
  assert.equal(parsed.usage.total_tokens, 5);
  assert.equal(
    parseAgyOutput('{"event":"init","conversation_id":"id"}').parsed,
    false,
  );
  assert.equal(parseAgyOutput("[]").parsed, false);
  assert.equal(parseAgyOutput("").status, "EMPTY_RESPONSE");
  assert.equal(
    parseAgyOutput('{"status":"ERROR","error":{"message":"bad"}}').error,
    '{"message":"bad"}',
  );
});

test("all output fields fit the configured budget with metadata retained", () => {
  const result = toToolResult(
    {
      ok: false,
      status: "ERROR",
      response: '"\n語'.repeat(40_000),
      exitCode: 1,
      conversationId: "test-id",
      error: "error".repeat(10_000),
      stderr: "failure".repeat(10_000),
      deniedActions: ["denied".repeat(10_000)],
      usage: { huge: "x".repeat(10_000) },
    },
    1_024,
  );
  assert.ok(result.content[0].text.length <= 1_024);
  assert.deepEqual(
    JSON.parse(result.content[0].text),
    result.structuredContent,
  );
  assert.equal(result.structuredContent.conversation_id, "test-id");
  assert.equal(result.structuredContent.truncated, true);
  assert.equal(result.isError, true);
});

test("malformed CLI strings cannot evade the MCP result budget through JSON escaping", () => {
  const controls = "\u0000".repeat(10_000);
  const result = toToolResult(
    {
      ok: false,
      status: controls,
      response: "",
      exitCode: null,
      conversationId: controls,
      error: controls,
    },
    1_024,
  );
  assert.ok(result.content[0].text.length <= 1_024);
  assert.deepEqual(
    JSON.parse(result.content[0].text),
    result.structuredContent,
  );
  assert.equal(result.structuredContent.truncated, true);
});

test("runAgy classifies agy v1.5.20 missing conversation stderr as CONVERSATION_NOT_FOUND", async () => {
  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_ENV_ISOLATION: "off",
    AGY_MCP_GUARD: "off",
  });

  const missingId = "055a398f-db14-4c5f-abbb-1bf03f8120a7";
  const convNotFoundRunner = {
    run: async () => ({
      stdout: "",
      stderr: `Error: conversation "${missingId}" not found\n`,
      exitCode: 1,
    }),
  };
  const convRes = await runAgy(
    {
      prompt: "resume",
      workspace: process.cwd(),
      conversationId: missingId,
    },
    config,
    convNotFoundRunner,
  );
  assert.equal(convRes.ok, false);
  assert.equal(convRes.status, "CONVERSATION_NOT_FOUND");
  assert.match(convRes.error ?? "", /not found/i);
  assert.match(convRes.error ?? "", /antigravity_run/);

  const sessionNotFoundRunner = {
    run: async () => ({
      stdout: "",
      stderr: "rpc error: session not found\n",
      exitCode: 1,
    }),
  };
  const sessionRes = await runAgy(
    {
      prompt: "resume",
      workspace: process.cwd(),
      conversationId: missingId,
    },
    config,
    sessionNotFoundRunner,
  );
  assert.equal(sessionRes.ok, false);
  assert.equal(sessionRes.status, "CONVERSATION_NOT_FOUND");
  assert.match(sessionRes.error ?? "", /antigravity_run/);
});

test("runAgy redirects outside env/cache roots to sandbox-safe temp base for sandbox autonomy and auto mode", async (t) => {
  const fakeTmp = mkdtempSync(path.join(os.tmpdir(), "agy-sandbox-run-tmp-"));
  const origTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = fakeTmp;
  t.after(() => {
    if (origTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = origTmpdir;
    rmSync(fakeTmp, { recursive: true, force: true });
  });

  const expectedSandboxBase = sandboxTempBasePath(fakeTmp);
  const expectedSandboxEnv = path.join(expectedSandboxBase, "env");
  const expectedSandboxCache = path.join(expectedSandboxBase, "cache");

  // Point envRoot/cacheRoot at a path outside both fakeTmp and workspace;
  // sandbox/auto runs must never try to create directories there.
  const outsideState = path.join(os.homedir(), ".local", "state");
  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    XDG_STATE_HOME: outsideState,
    AGY_MCP_ENV_ISOLATION: "full",
    AGY_MCP_GUARD: "off",
  });

  const convIdSandbox = "11111111-1111-4111-8111-111111111111";
  const observedSandboxEnvs = [];
  const fakeRunner = {
    run: async (opts) => {
      observedSandboxEnvs.push(opts.env);
      const id =
        observedSandboxEnvs.length === 1
          ? convIdSandbox
          : "22222222-2222-4222-8222-222222222222";
      return {
        stdout: JSON.stringify({
          event: "result",
          result: { status: "SUCCESS", response: "ok", conversation_id: id },
        }),
        stderr: "",
        exitCode: 0,
      };
    },
  };

  const sandboxRes = await runAgy(
    { prompt: "run in sandbox", workspace: process.cwd(), autonomy: "sandbox" },
    config,
    fakeRunner,
  );
  assert.equal(sandboxRes.ok, true);
  assert.ok(observedSandboxEnvs[0].GOBIN.startsWith(expectedSandboxEnv));
  assert.ok(observedSandboxEnvs[0].GOCACHE.startsWith(expectedSandboxCache));
  assert.equal(existsSync(path.join(expectedSandboxEnv, convIdSandbox)), true);

  const autoRes = await runAgy(
    { prompt: "run in auto mode", workspace: process.cwd(), mode: "auto" },
    config,
    fakeRunner,
  );
  assert.equal(autoRes.ok, true);
  assert.ok(observedSandboxEnvs[1].GOBIN.startsWith(expectedSandboxEnv));
  assert.ok(observedSandboxEnvs[1].GOCACHE.startsWith(expectedSandboxCache));

  // Tampered sandbox temp base (symlink) must fail closed
  const tamperedTmp = mkdtempSync(
    path.join(os.tmpdir(), "agy-sandbox-tamper-"),
  );
  const decoyTarget = mkdtempSync(path.join(os.tmpdir(), "agy-sandbox-decoy-"));
  t.after(() => {
    rmSync(tamperedTmp, { recursive: true, force: true });
    rmSync(decoyTarget, { recursive: true, force: true });
  });
  symlinkSync(decoyTarget, sandboxTempBasePath(tamperedTmp), "dir");
  process.env.TMPDIR = tamperedTmp;
  await assert.rejects(
    () =>
      runAgy(
        { prompt: "tampered", workspace: process.cwd(), autonomy: "sandbox" },
        config,
        fakeRunner,
      ),
    /not a regular directory/i,
  );
});
