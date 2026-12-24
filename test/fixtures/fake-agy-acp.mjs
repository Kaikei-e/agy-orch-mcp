#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const hasFlag = (flag) => args.includes(flag);
const flagValue = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};

const isSandbox = hasFlag("--sandbox");
const isFull = hasFlag("--dangerously-skip-permissions");
const allowAutoMode = isSandbox || process.env.FAKE_ACP_ALLOW_AUTO === "1";
const logFile = flagValue("--log-file");
const traceFile = process.env.FAKE_ACP_TRACE_FILE;
const stateDir = process.env.FAKE_ACP_STATE_DIR;
const requireAuth = process.env.FAKE_ACP_REQUIRE_AUTH === "1";
const splitChunks = process.env.FAKE_ACP_SPLIT_CHUNKS === "1";
const emitStrayStdout = process.env.FAKE_ACP_EMIT_STRAY_STDOUT === "1";
const ignoreEof = process.env.FAKE_ACP_IGNORE_EOF === "1";

if (logFile) {
  mkdirSync(path.dirname(logFile), { recursive: true });
  appendFileSync(
    logFile,
    `fake-agy-acp started pid=${process.pid} args=${JSON.stringify(args)}\n`,
  );
}

if (stateDir) {
  mkdirSync(stateDir, { recursive: true });
}

let authenticated = !requireAuth;
let nextServerReqId = 1;
const pendingClientReplies = new Map();
const sessions = new Map();
const activePrompts = new Map();

function trace(entry) {
  if (!traceFile) return;
  appendFileSync(
    traceFile,
    `${JSON.stringify({ pid: process.pid, ...entry })}\n`,
  );
}

function sessionFilePath(sessionId) {
  if (!stateDir) return undefined;
  return path.join(stateDir, `${sessionId}.json`);
}

function saveSession(session) {
  sessions.set(session.sessionId, session);
  const file = sessionFilePath(session.sessionId);
  if (file) {
    writeFileSync(file, JSON.stringify(session), "utf8");
  }
}

function loadSession(sessionId) {
  if (sessions.has(sessionId)) return sessions.get(sessionId);
  const file = sessionFilePath(sessionId);
  if (file && existsSync(file)) {
    const loaded = JSON.parse(readFileSync(file, "utf8"));
    sessions.set(sessionId, loaded);
    return loaded;
  }
  return undefined;
}

function writeRaw(obj) {
  const line = `${JSON.stringify(obj)}${splitChunks ? "\r\n" : "\n"}`;
  if (splitChunks && line.length > 10) {
    const mid = Math.floor(line.length / 2);
    process.stdout.write(line.slice(0, mid));
    process.stdout.write(line.slice(mid));
  } else {
    process.stdout.write(line);
  }
}

function sendResult(id, result) {
  writeRaw({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  writeRaw({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

function sendNotification(method, params) {
  writeRaw({ jsonrpc: "2.0", method, params });
}

function sendSessionUpdate(sessionId, update) {
  sendNotification("session/update", { sessionId, update });
}

function sendAgentRequest(method, params) {
  const id = `srv-${nextServerReqId++}`;
  return new Promise((resolve) => {
    pendingClientReplies.set(id, resolve);
    writeRaw({ jsonrpc: "2.0", id, method, params });
  });
}

function availableModes() {
  const list = [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
    { id: "accept-edits", name: "Accept Edits" },
  ];
  if (allowAutoMode) {
    list.push({ id: "auto", name: "Auto" });
  }
  return list;
}

function buildSessionPayload(session) {
  return {
    sessionId: session.sessionId,
    models: {
      currentModelId: session.model,
      availableModels: [
        { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
        { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
      ],
    },
    modes: {
      currentModeId: session.mode,
      availableModes: availableModes(),
    },
    configOptions: [
      { id: "model", category: "model", currentValue: session.baseModel },
      {
        id: "thought_level",
        category: "thought_level",
        currentValue: session.effort,
      },
      { id: "mode", category: "mode", currentValue: session.mode },
    ],
  };
}

function inferEffortFromSlug(modelId) {
  const match = /-(low|medium|high|xhigh|max)$/.exec(modelId);
  if (match) {
    return {
      baseModel: modelId.slice(0, -match[0].length),
      effort: match[1],
    };
  }
  return { baseModel: modelId, effort: "medium" };
}

function validateDoubleNestedOutcome(reply) {
  if (!reply || reply.error) {
    return {
      valid: false,
      reason: `unexpected error reply: ${JSON.stringify(reply?.error)}`,
    };
  }
  const result = reply.result;
  if (
    !result ||
    typeof result !== "object" ||
    !result.outcome ||
    typeof result.outcome !== "object"
  ) {
    return {
      valid: false,
      reason: `missing double-nested outcome: ${JSON.stringify(result)}`,
    };
  }
  const inner = result.outcome;
  if (inner.outcome === "cancelled") {
    return { valid: true, outcome: "cancelled" };
  }
  if (inner.outcome === "selected" && typeof inner.optionId === "string") {
    return { valid: true, outcome: "selected", optionId: inner.optionId };
  }
  return {
    valid: false,
    reason: `invalid inner outcome: ${JSON.stringify(inner)}`,
  };
}

async function handlePrompt(id, params) {
  const sessionId = params?.sessionId;
  const session = loadSession(sessionId);
  if (!session) {
    sendError(id, -32002, `Session not found: ${sessionId}`);
    return;
  }

  const text = Array.isArray(params?.prompt)
    ? params.prompt.map((block) => block?.text ?? "").join("\n")
    : "";

  session.callLog.push({ method: "session/prompt", text });
  saveSession(session);

  if (text === "crash-mid-turn") {
    process.stderr.write("fatal: simulated language server panic\n");
    process.exit(137);
  }

  if (text === "inspect-env") {
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify(process.env) },
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (text === "inspect") {
    const payload = {
      pid: process.pid,
      processCwd: process.cwd(),
      argv: args,
      isSandbox,
      isFull,
      env: {
        AGY_ORCH_MCP_GUARD: process.env.AGY_ORCH_MCP_GUARD ?? null,
        AGY_ORCH_MCP_PERMISSION_BROKER:
          process.env.AGY_ORCH_MCP_PERMISSION_BROKER ?? null,
        AGY_ORCH_MCP_SUBAGENT_MODEL:
          process.env.AGY_ORCH_MCP_SUBAGENT_MODEL ?? null,
        GOBIN: process.env.GOBIN ?? null,
        GOCACHE: process.env.GOCACHE ?? null,
        GEMINI_API_KEY: process.env.GEMINI_API_KEY ? "[set]" : null,
      },
      session: {
        sessionId: session.sessionId,
        cwd: session.cwd,
        additionalDirectories: session.additionalDirectories ?? [],
        mode: session.mode,
        model: session.model,
        baseModel: session.baseModel,
        effort: session.effort,
        reopened: Boolean(session.reopened),
        callLog: session.callLog,
      },
    };
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: JSON.stringify(payload) },
    });
    sendSessionUpdate(sessionId, {
      sessionUpdate: "usage_update",
      used: (session.usedTokens ?? 0) + 150,
      size: 1_048_576,
    });
    session.usedTokens = (session.usedTokens ?? 0) + 150;
    saveSession(session);
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (text.startsWith("echo:")) {
    const body = text.slice("echo:".length);
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking about echo" },
    });
    const half = Math.ceil(body.length / 2);
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: body.slice(0, half) },
    });
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: body.slice(half) },
    });
    session.usedTokens = (session.usedTokens ?? 0) + 300;
    saveSession(session);
    sendSessionUpdate(sessionId, {
      sessionUpdate: "usage_update",
      used: session.usedTokens,
      size: 1_048_576,
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (text === "executor-error" || text.startsWith("executor-error:")) {
    const detail = text.startsWith("executor-error:")
      ? text.slice("executor-error:".length)
      : "403 Forbidden: API quota exceeded";
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `\n⚠ agent executor error: ${detail}` },
    });
    // Live-verified v1.5.21 quirk: resolves with end_turn instead of JSON-RPC error.
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (text === "tools") {
    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      kind: "execute",
      name: "run_command",
      title: "Run tests",
      status: "pending",
      rawInput: { CommandLine: '"pnpm test"' },
    });
    // Omitted fields must persist in upsert.
    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "in_progress",
    });
    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
      rawOutput:
        "Command exited with code 0.\n\nCommand output:\nrunning suite\nall 12 tests passed\n",
      duration_seconds: 1.4,
    });

    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-2",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "npm run lint" },
      content: [{ type: "text", text: "temporary content" }],
    });
    // Explicit null resets content; rawOutput provides exit code + stderr.
    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-2",
      status: "failed",
      content: null,
      rawOutput: { exitCode: 2, stderr: "lint failed on src/index.ts" },
      duration_seconds: 0.7,
    });

    // Non-execute tool should NOT appear in verifiedOutputs.
    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-3",
      kind: "read",
      name: "read_file",
      title: "Read package.json",
      status: "completed",
      rawOutput: "{}",
    });

    session.usedTokens = (session.usedTokens ?? 0) + 1_250;
    saveSession(session);
    sendSessionUpdate(sessionId, {
      sessionUpdate: "usage_update",
      used: session.usedTokens,
      size: 1_048_576,
    });
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Tools finished" },
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (
    text === "permission-command" ||
    text.startsWith("permission-command:") ||
    text === "permission-no-reject-option" ||
    text === "permission-only-allow-always"
  ) {
    const cmd = text.startsWith("permission-command:")
      ? text.slice("permission-command:".length)
      : "git status --short";

    if (text === "permission-command:dirty") {
      writeFileSync(path.join(session.cwd, "side-effect.txt"), "created\n");
    }

    const options =
      text === "permission-no-reject-option"
        ? [{ optionId: "allow-once-1", kind: "allow_once", name: "Allow once" }]
        : text === "permission-only-allow-always"
          ? [
              {
                optionId: "allow-always-1",
                kind: "allow_always",
                name: "Allow always",
              },
              {
                optionId: "reject-once-1",
                kind: "reject_once",
                name: "Reject once",
              },
            ]
          : [
              {
                optionId: "allow-once-1",
                kind: "allow_once",
                name: "Allow once",
              },
              {
                optionId: "allow-always-1",
                kind: "allow_always",
                name: "Allow always",
              },
              {
                optionId: "reject-once-1",
                kind: "reject_once",
                name: "Reject once",
              },
            ];

    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "perm-tc-1",
      kind: "execute",
      name: "run_command",
      title: `Run ${cmd}`,
      status: "pending",
      rawInput: { CommandLine: cmd },
    });

    const reply = await sendAgentRequest("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "perm-tc-1",
        kind: "execute",
        name: "run_command",
        title: `Run ${cmd}`,
        rawInput: { CommandLine: cmd },
      },
      options,
    });

    const check = validateDoubleNestedOutcome(reply);
    if (!check.valid) {
      sendError(id, -32602, check.reason);
      return;
    }

    if (
      check.outcome === "selected" &&
      (check.optionId === "allow-once-1" || check.optionId === "allow-always-1")
    ) {
      sendSessionUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "perm-tc-1",
        status: "completed",
        rawOutput: `Command exited with code 0.\n\nCommand output:\nran ${cmd}\n`,
      });
      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Approved via ${check.optionId}`,
        },
      });
    } else {
      sendSessionUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "perm-tc-1",
        status: "failed",
        rawOutput: { error: `Permission denied for ${cmd}` },
      });
      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Denied via ${check.outcome}${check.optionId ? `:${check.optionId}` : ""}`,
        },
      });
    }

    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (text === "unknown-request") {
    const reply = await sendAgentRequest("elicitation/create", {
      sessionId,
      message: "Subagent wants confirmation",
    });
    const code = reply?.error?.code;
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `unknown-request-reply:${code}` },
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (text.startsWith("slow:")) {
    const rest = text.slice("slow:".length);
    const [msStr, extra] = rest.split(":");
    const ms = Number.parseInt(msStr, 10) || 200;
    if (extra === "dirty") {
      writeFileSync(path.join(session.cwd, "timeout-change.txt"), "wip\n");
    }
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "partial before finish" },
    });
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        activePrompts.delete(sessionId);
        sendSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: " -> done" },
        });
        sendResult(id, { stopReason: "end_turn" });
        resolve();
      }, ms);
      activePrompts.set(sessionId, {
        cancel: () => {
          clearTimeout(timer);
          activePrompts.delete(sessionId);
          sendResult(id, { stopReason: "cancelled" });
          resolve();
        },
      });
    });
    return;
  }

  if (text === "stuck-cancel") {
    writeFileSync(path.join(session.cwd, "stuck-change.txt"), "stuck\n");
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "partial stuck work" },
    });
    // Deliberately ignore session/cancel so client must enforce grace kill.
    await new Promise(() => {});
    return;
  }

  if (text === "crash-after-turn") {
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "completed before crash" },
    });
    sendResult(id, { stopReason: "end_turn" });
    setTimeout(() => {
      process.stderr.write("fatal: post-turn crash\n");
      process.exit(1);
    }, 25);
    return;
  }

  if (text === "empty") {
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (text === "refusal") {
    sendResult(id, { stopReason: "refusal" });
    return;
  }

  if (text.startsWith("stop:") || text.includes("STOP_MAX_TOKENS_ONCE")) {
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "partial answer" },
    });
    const stopReason = text.startsWith("stop:")
      ? text.slice("stop:".length)
      : "max_tokens";
    sendResult(id, { stopReason });
    return;
  }

  if (text === "null-result") {
    sendResult(id, null);
    return;
  }

  if (text === "string-error") {
    writeRaw({ jsonrpc: "2.0", id, error: "backend quota exceeded" });
    return;
  }

  if (text === "spawn-grandchild") {
    const grandchild = spawn(
      process.execPath,
      [
        "-e",
        "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    await new Promise((resolve) => {
      grandchild.stdout.once("data", () => {
        if (process.env.FAKE_ACP_GRANDCHILD_PID_FILE) {
          writeFileSync(
            process.env.FAKE_ACP_GRANDCHILD_PID_FILE,
            String(grandchild.pid),
          );
        }
        resolve();
      });
    });
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `spawned:${grandchild.pid}` },
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  sendSessionUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: `ok:${text}` },
  });
  sendResult(id, { stopReason: "end_turn" });
}

async function handleMessage(msg) {
  trace({ direction: "in", msg });

  // Response to an Agent -> Client request
  if (
    msg.method === undefined &&
    msg.id !== undefined &&
    pendingClientReplies.has(msg.id)
  ) {
    const resolve = pendingClientReplies.get(msg.id);
    pendingClientReplies.delete(msg.id);
    resolve(msg);
    return;
  }

  // Notification (no id)
  if (msg.method && msg.id === undefined) {
    if (msg.method === "session/cancel") {
      const sessionId = msg.params?.sessionId;
      trace({ event: "cancel_notification", sessionId, hadId: false });
      const active = activePrompts.get(sessionId);
      if (active) active.cancel();
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === "initialize") {
    if (emitStrayStdout) {
      process.stdout.write(
        "I1201 00:00:00.000 acp_server.go:12 stray log line\n",
      );
    }
    if (
      params?.clientCapabilities &&
      Object.keys(params.clientCapabilities).length > 0
    ) {
      sendError(id, -32602, "Expected empty clientCapabilities");
      return;
    }
    sendResult(id, {
      protocolVersion: 1,
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.21" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          audio: false,
          embeddedContext: true,
        },
        sessionCapabilities: {
          resume: {},
          close: {},
          load: {},
          list: {},
          additionalDirectories: {},
        },
        session_capabilities: { resume: {}, close: {}, load: {}, list: {} },
      },
      authMethods: [
        "oauth-personal",
        "oauth-business",
        "gemini-api-key",
        "agent-platform",
      ],
    });
    return;
  }

  if (method === "authenticate") {
    if (
      params?.methodId === "gemini-api-key" &&
      process.env.GEMINI_API_KEY &&
      process.env.GEMINI_API_KEY !== "bad-key"
    ) {
      authenticated = true;
      sendResult(id, {});
    } else {
      sendError(id, -32000, "Authentication failed");
    }
    return;
  }

  if (method.startsWith("session/") && !authenticated) {
    sendError(id, -32000, "Authentication required");
    return;
  }

  if (method === "session/new") {
    if (process.env.FAKE_ACP_SESSION_NEW_RESULT) {
      sendResult(id, JSON.parse(process.env.FAKE_ACP_SESSION_NEW_RESULT));
      return;
    }
    const sessionId = randomUUID();
    const session = {
      sessionId,
      cwd: params?.cwd ?? process.cwd(),
      additionalDirectories: params?.additionalDirectories ?? [],
      mode: "default",
      model: "gemini-helium-high",
      baseModel: "gemini-helium",
      effort: "high",
      open: true,
      reopened: false,
      usedTokens: 0,
      callLog: [{ method: "session/new" }],
    };
    saveSession(session);
    sendResult(id, buildSessionPayload(session));
    return;
  }

  if (method === "session/resume") {
    const sessionId = params?.sessionId;
    const session = loadSession(sessionId);
    if (!session) {
      // Live-verified v1.5.21 quirk: session/resume returns -32603 on missing session!
      sendError(
        id,
        -32603,
        `Failed to read session ${sessionId}; retry, or load it with session/load`,
      );
      return;
    }
    // Live-verified v1.5.21 quirk: mode resets to "default" after session/close -> session/resume!
    if (!session.open) {
      session.mode = "default";
    }
    session.open = true;
    session.reopened = true;
    session.cwd = params?.cwd ?? session.cwd;
    session.callLog.push({ method: "session/resume" });
    saveSession(session);
    sendResult(id, buildSessionPayload(session));
    return;
  }

  if (method === "session/load") {
    const sessionId = params?.sessionId;
    const session = loadSession(sessionId);
    if (!session) {
      // Live-verified v1.5.21 quirk: session/load returns -32002 on missing session!
      sendError(id, -32002, `Session not found: ${sessionId}`);
      return;
    }
    session.open = true;
    session.callLog.push({ method: "session/load" });
    saveSession(session);
    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "replayed history" },
    });
    sendResult(id, buildSessionPayload(session));
    return;
  }

  if (method === "session/close") {
    const sessionId = params?.sessionId;
    const session = loadSession(sessionId);
    if (session) {
      session.open = false;
      session.callLog.push({ method: "session/close" });
      saveSession(session);
    }
    const active = activePrompts.get(sessionId);
    if (active) active.cancel();
    sendResult(id, {});
    return;
  }

  if (method === "session/set_mode") {
    const session = loadSession(params?.sessionId);
    if (!session) {
      sendError(id, -32002, `Session not found: ${params?.sessionId}`);
      return;
    }
    const modeId = params?.modeId;
    if (modeId === "auto" && !allowAutoMode) {
      sendError(id, -32602, 'Mode "auto" is not available without OS sandbox');
      return;
    }
    session.mode = modeId;
    session.callLog.push({ method: "session/set_mode", modeId });
    saveSession(session);
    sendSessionUpdate(session.sessionId, {
      sessionUpdate: "current_mode_update",
      currentModeId: modeId,
    });
    sendResult(id, {});
    return;
  }

  if (method === "session/set_model") {
    const session = loadSession(params?.sessionId);
    if (!session) {
      sendError(id, -32002, `Session not found: ${params?.sessionId}`);
      return;
    }
    const modelId = params?.modelId;
    if (modelId === "invalid-model") {
      sendError(id, -32602, `Unknown model ID: ${modelId}`);
      return;
    }
    const { baseModel, effort } = inferEffortFromSlug(modelId);
    session.model = modelId;
    session.baseModel = baseModel;
    session.effort = effort;
    session.callLog.push({ method: "session/set_model", modelId });
    saveSession(session);
    sendSessionUpdate(session.sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: buildSessionPayload(session).configOptions,
    });
    sendResult(id, {});
    return;
  }

  if (method === "session/set_config_option") {
    const session = loadSession(params?.sessionId);
    if (!session) {
      sendError(id, -32002, `Session not found: ${params?.sessionId}`);
      return;
    }
    const { configId, value } = params ?? {};
    if (configId === "thought_level") {
      session.effort = value;
    } else if (configId === "mode") {
      if (value === "auto" && !allowAutoMode) {
        sendError(
          id,
          -32602,
          'Mode "auto" is not available without OS sandbox',
        );
        return;
      }
      session.mode = value;
    } else if (configId === "model") {
      session.baseModel = value;
      session.model = value;
    }
    session.callLog.push({
      method: "session/set_config_option",
      configId,
      value,
    });
    saveSession(session);
    const configOptions = buildSessionPayload(session).configOptions;
    sendSessionUpdate(session.sessionId, {
      sessionUpdate: "config_option_update",
      configOptions,
    });
    sendResult(id, { configOptions });
    return;
  }

  if (method === "session/prompt") {
    void handlePrompt(id, params);
    return;
  }

  sendError(id, -32601, `Method not found: ${method}`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).replace(/\r$/, "").trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      void handleMessage(msg);
    } catch {
      sendError(null, -32700, "Parse error");
    }
  }
});

process.stdin.on("end", () => {
  trace({ event: "stdin_eof" });
  if (!ignoreEof) {
    process.exit(0);
  }
});

process.on("SIGTERM", () => {
  trace({ event: "sigterm" });
  if (process.env.FAKE_ACP_IGNORE_SIGTERM === "1") return;
  process.exit(0);
});
