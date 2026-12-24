import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ArtifactStore } from "../artifacts/store.js";
import {
  FIXED_DENY_RULES,
  GUARD_ENV,
  PERMISSION_BROKER_ENV,
  SUBAGENT_MODEL_ENV,
  defaultHooksPath,
  evaluateCommand,
  guardHookCommand,
  guardStatus,
  type GuardStatus,
} from "../guard.js";
import { auditWorkspaceHarness } from "../harness-audit.js";
import {
  isolatedEnv,
  sandboxSafeRoots,
  type IsolationMode,
} from "../isolation.js";
import {
  commandAllowedByRules,
  loadPermissionRules,
  preflightWarnings,
  type PermissionRules,
} from "../preflight.js";
import { isReadOnlyCommand } from "../read-only-command.js";
import type { RunResult } from "../run-result.js";
import { readDeniedCommands, readLastPlannerText } from "../transcript.js";
import {
  AcpOutputLimitError,
  AcpSpawnError,
  AcpTransportError,
} from "./client.js";
import {
  AcpLedger,
  type AcpDeniedAction,
  type PermissionDenialReason,
} from "./ledger.js";
import { AcpPool, type WarmSession } from "./pool.js";
import {
  asRecord,
  AcpRpcError,
  cancelPermissionOutcome,
  ensureSecureDir,
  isSessionNotFoundError,
  resolveAcpTempSubdir,
  selectPermissionOutcome,
  type AcpAutonomy,
  type AcpEffort,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpRunMode,
  type AcpSessionPromptResult,
  type AcpStopReason,
} from "./protocol.js";

export const MAX_TURN_SECONDS = 900;
const DEFAULT_CANCEL_GRACE_MS = 10_000;

export interface AcpRunOptions {
  prompt: string;
  workspace: string;
  model?: string;
  mode?: AcpRunMode;
  effort?: AcpEffort;
  autonomy?: AcpAutonomy;
  timeoutSec?: number;
  conversationId?: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  returnMode?: "raw" | "digest";
  traceId?: string;
  runId?: string;
  store?: ArtifactStore;
  structuredHandoff?: boolean;
  queueTimeoutMs?: number;
  onQueued?: (position: number) => void;
  additionalDirectories?: string[];
  /** Override cancel grace window in ms (defaults to 10_000; useful in tests). */
  cancelGraceMs?: number;
}

export interface AcpConfig {
  bin: string;
  defaultWorkspace: string;
  defaultModel?: string;
  subagentModel?: string;
  maxBufferBytes: number;
  maxConcurrent: number;
  allowFullAutonomy: boolean;
  guard: boolean;
  envIsolation: IsolationMode;
  envRoot: string;
  cacheRoot: string;
  acpIdleTimeoutSec?: number;
  acpProcessPerSession?: boolean;
  /** Optional extra environment variables for spawned ACP processes. */
  acpEnv?: Record<string, string>;
  /** Optional hooks.json path override (useful in tests). */
  hooksPath?: string;
  /** Optional agy settings.json path override for permission rules (useful in tests). */
  permissionSettingsPath?: string;
  /** Optional temp base directory override for sandbox-safe ACP env/logs. */
  tempBaseDir?: string;
}

export interface CliFallbackDecision {
  fallback: boolean;
  reason?: string;
}

/**
 * Determines whether a turn must fall back to the `-p stream-json` CLI transport:
 * - `structuredHandoff: true` requires `--json-schema`, which `agy acp` lacks.
 * - Prompts starting with `/` trigger slash-command expansion in `agy acp`, which
 *   lacks `--disable-slash-commands`.
 */
export function requiresCliFallback(
  options: Pick<AcpRunOptions, "prompt" | "structuredHandoff">,
): CliFallbackDecision {
  if (options.structuredHandoff) {
    return {
      fallback: true,
      reason: "ACP transport does not support --json-schema structured handoff",
    };
  }
  if (options.prompt.trimStart().startsWith("/")) {
    return {
      fallback: true,
      reason:
        "ACP transport does not support --disable-slash-commands for prompts starting with '/'",
    };
  }
  return { fallback: false };
}

const guardHookScriptPath = fileURLToPath(
  new URL("../guard-hook.js", import.meta.url),
);
let cachedGuardCheck: { hooksPath: string; status: GuardStatus } | undefined;

function checkGuardOnce(customHooksPath?: string): GuardStatus {
  const hooksPath = customHooksPath ?? defaultHooksPath();
  if (cachedGuardCheck?.hooksPath === hooksPath) {
    return cachedGuardCheck.status;
  }
  const status = guardStatus(
    hooksPath,
    guardHookCommand(process.execPath, guardHookScriptPath),
  );
  cachedGuardCheck = { hooksPath, status };
  return status;
}

function effectiveTurnSeconds(timeoutSec: number | undefined): number {
  return Math.min(timeoutSec ?? MAX_TURN_SECONDS, MAX_TURN_SECONDS);
}

function canonicalizeNearest(target: string): string {
  const resolved = path.resolve(target);
  const parts: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = realpathSync(current);
      return parts.length > 0 ? path.join(real, ...parts.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      parts.push(path.basename(current));
      current = parent;
    }
  }
}

function isInsideDirectory(target: string, parent: string): boolean {
  const rel = path.relative(
    canonicalizeNearest(parent),
    canonicalizeNearest(target),
  );
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function readWorkspaceChanges(
  workspace: string,
): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", workspace, "status", "--porcelain=v1", "--untracked-files=all"],
      { timeout: 10_000, encoding: "utf8" },
      (error, stdout) => {
        if (error || typeof stdout !== "string") {
          resolve(undefined);
          return;
        }
        const lines = stdout
          .replace(/\r?\n$/, "")
          .split(/\r?\n/)
          .filter((line) => line.length > 0)
          .slice(0, 50);
        resolve(lines.length > 0 ? lines : undefined);
      },
    );
  });
}

const DENIAL_REMEDIES: Record<PermissionDenialReason, string> = {
  "plan-mode":
    "mode=plan approves only read-only inspection commands (git log/show/diff/status, rg, grep, ls, cat, head, tail, wc, find without -exec/-delete, sed without -i, go test/vet/list, cargo check/test). Read web pages with search_web, its domain argument set to the primary source, instead of curl or wget; continue with mode accept-edits or auto to build, write files or run anything else.",
  "not-allow-listed":
    'the command is not covered by permissions.allow in ~/.gemini/antigravity-cli/settings.json: name a permitted alternative when continuing, or add its prefix (e.g. "command(bun)") before retrying.',
  "shell-construct":
    "redirections, command substitution and similar shell constructs are never auto-approved: ask for the plain command and let the tool result carry its output.",
  "remote-mutation":
    "remote mutations (git push, gh ... create/merge, ...) are always rejected for workers; the host must perform them.",
  "sandbox-autonomy":
    "autonomy=sandbox rejects every escalated permission request; use autonomy safe with an allow-listed command if it must run unsandboxed.",
  "not-a-command":
    "agy asked to approve a non-command action (e.g. access outside the workspace), which safe autonomy rejects; keep the task inside the workspace.",
};

function deniedGuidance(
  commands: string[] | undefined,
  actions: readonly AcpDeniedAction[] | undefined,
): string {
  const listed = commands?.length
    ? ` Denied commands: ${commands.map((command) => `\`${command}\``).join(", ")}.`
    : "";
  const reasons = [
    ...new Set(
      (actions ?? []).flatMap((action) =>
        action.reason ? [action.reason] : [],
      ),
    ),
  ];
  const remedies =
    reasons.length > 0
      ? ` Why: ${reasons.map((reason) => DENIAL_REMEDIES[reason]).join(" ")}`
      : ' Either continue this conversation stating the permitted alternative (e.g. "X is unavailable; use Y instead"), ' +
        'or add the command prefix to permissions.allow in ~/.gemini/antigravity-cli/settings.json (e.g. "command(bun)") before retrying.';
  return (
    `agy reported denied actions under headless permission handling.${listed} ` +
    `Review side effects with git status.${remedies}`
  );
}

function resolveWorkerEnv(
  autonomy: AcpAutonomy,
  mode: AcpRunMode,
  workspace: string,
  config: AcpConfig,
  pool: AcpPool,
): {
  env: Record<string, string>;
  envProfileKey: string;
  workerEnvDir?: string;
} {
  const baseEnv: Record<string, string> = {
    ...(config.acpEnv ?? {}),
    ...(autonomy !== "full" && config.guard
      ? { [GUARD_ENV]: "1", [PERMISSION_BROKER_ENV]: "acp" }
      : {}),
    ...(config.subagentModel
      ? { [SUBAGENT_MODEL_ENV]: config.subagentModel }
      : {}),
  };

  if (config.envIsolation === "off") {
    const sorted = Object.entries(baseEnv)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("\0");
    const envProfileKey = createHash("sha256")
      .update(`off\0${sorted}`)
      .digest("hex")
      .slice(0, 16);
    return { env: baseEnv, envProfileKey };
  }

  const tempBase = config.tempBaseDir ?? os.tmpdir();
  let needsSandboxTemp = false;
  if (autonomy === "sandbox" || mode === "auto") {
    if (config.tempBaseDir === undefined) {
      const safe = sandboxSafeRoots(
        config.envRoot,
        config.cacheRoot,
        workspace,
      );
      needsSandboxTemp = safe.redirected;
    } else {
      needsSandboxTemp =
        (!isInsideDirectory(config.envRoot, tempBase) &&
          !isInsideDirectory(config.envRoot, workspace)) ||
        (!isInsideDirectory(config.cacheRoot, tempBase) &&
          !isInsideDirectory(config.cacheRoot, workspace));
    }
  }

  const effectiveEnvRoot = needsSandboxTemp
    ? resolveAcpTempSubdir("env", tempBase)
    : config.envRoot;
  const effectiveCacheRoot = needsSandboxTemp
    ? resolveAcpTempSubdir("cache", tempBase)
    : config.cacheRoot;

  const sortedBase = Object.entries(baseEnv)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\0");
  const profileSeed = `${config.envIsolation}\0${autonomy}\0${path.resolve(workspace)}\0${effectiveEnvRoot}\0${effectiveCacheRoot}\0${sortedBase}`;
  const envProfileKey = createHash("sha256")
    .update(profileSeed)
    .digest("hex")
    .slice(0, 16);

  const workerEnvDir = path.join(
    effectiveEnvRoot,
    `acp-${process.pid}-${pool.id}-${envProfileKey}`,
  );
  ensureSecureDir(workerEnvDir);
  pool.registerTempDir(workerEnvDir);

  const isoEnv = isolatedEnv(
    config.envIsolation,
    workerEnvDir,
    effectiveCacheRoot,
  );
  return {
    env: { ...isoEnv, ...baseEnv },
    envProfileKey,
    workerEnvDir,
  };
}

/** Why a turn that ended without an RPC error is still not a finished answer. */
function describeStop(
  reason: AcpStopReason,
): { status: string; error: string; resumable: boolean } | undefined {
  switch (reason) {
    case "end_turn":
      return undefined;
    case "cancelled":
      return {
        status: "CANCELED",
        error: "agy cancelled the turn",
        resumable: false,
      };
    case "refusal":
      return {
        status: "ERROR",
        error: "agy refused the request",
        resumable: false,
      };
    case "max_tokens":
    case "max_turn_requests":
      return {
        status: "ERROR",
        error: `agy stopped before it finished (${reason}), so the response is partial. Resume with antigravity_continue using conversation_id.`,
        resumable: true,
      };
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

function extractPermissionCommand(
  params: AcpRequestPermissionParams,
): string | undefined {
  const input = asRecord(params.toolCall?.rawInput);
  const cmd = input?.CommandLine ?? input?.command ?? input?.cmd;
  if (typeof cmd === "string" && cmd.trim()) return cmd.trim();
  const title = params.toolCall?.title ?? params.title;
  if (typeof title === "string" && title.trim()) return title.trim();
  return undefined;
}

function isExecRequest(params: AcpRequestPermissionParams): boolean {
  const toolCall = params.toolCall;
  return (
    toolCall?.kind === "execute" ||
    toolCall?.name === "run_command" ||
    toolCall?.name === "RunCommand"
  );
}

function isAllowListedCommand(
  params: AcpRequestPermissionParams,
  commandText: string | undefined,
  rules: PermissionRules,
): boolean {
  if (!isExecRequest(params) || commandText === undefined) return false;
  if (evaluateCommand(commandText).decision === "deny") return false;
  return commandAllowedByRules(commandText, rules, FIXED_DENY_RULES);
}

function denialReason(
  params: AcpRequestPermissionParams,
  commandText: string | undefined,
  autonomy: AcpAutonomy,
  mode: AcpRunMode,
  rules: PermissionRules,
): PermissionDenialReason | undefined {
  const isExec = isExecRequest(params);
  const verdict =
    commandText !== undefined ? evaluateCommand(commandText) : undefined;
  if (verdict?.rule === "remote") return "remote-mutation";
  // `plan` still inspects: it runs what autonomy permits as long as every
  // segment only reads (git log/diff, rg, find without -exec, go test, ...).
  if (
    mode === "plan" &&
    !(isExec && commandText !== undefined && isReadOnlyCommand(commandText))
  ) {
    return "plan-mode";
  }
  if (autonomy === "full") return undefined;
  if (autonomy === "sandbox") return "sandbox-autonomy";
  if (!isExec || commandText === undefined) return "not-a-command";
  if (verdict?.decision === "deny") return "shell-construct";
  // agy asks for `unsandboxed(<cmd>)` even when `command(<cmd>)` is allow-listed,
  // so `safe` approves exactly the commands the user's permissions.allow covers.
  return isAllowListedCommand(params, commandText, rules)
    ? undefined
    : "not-allow-listed";
}

function decidePermission(
  params: AcpRequestPermissionParams,
  autonomy: AcpAutonomy,
  mode: AcpRunMode,
  ledger: AcpLedger,
  rules: PermissionRules,
): AcpRequestPermissionResult {
  const options = params.options ?? [];
  const commandText = extractPermissionCommand(params);
  const reason = denialReason(params, commandText, autonomy, mode, rules);

  if (reason !== undefined) {
    const rejectOnce = options.find((opt) => opt.kind === "reject_once");
    if (rejectOnce) {
      ledger.recordPermissionDenial(params, "rejected", reason);
      return selectPermissionOutcome(rejectOnce.optionId);
    }
    ledger.recordPermissionDenial(params, "cancelled", reason);
    return cancelPermissionOutcome();
  }

  const allow =
    options.find((opt) => opt.kind === "allow_once") ??
    options.find((opt) => opt.kind === "allow_always");
  if (allow) {
    return selectPermissionOutcome(allow.optionId);
  }

  ledger.recordPermissionDenial(params, "cancelled");
  return cancelPermissionOutcome();
}

export async function runAgyViaAcp(
  options: AcpRunOptions,
  config: AcpConfig,
  pool: AcpPool,
): Promise<RunResult> {
  if (options.autonomy === "full" && !config.allowFullAutonomy) {
    return {
      ok: false,
      status: "POLICY_ERROR",
      response: "",
      exitCode: null,
      error:
        "full autonomy requires AGY_MCP_ALLOW_FULL_AUTONOMY=true in the server environment",
    };
  }
  if (options.conversationId?.includes("\0")) {
    return {
      ok: false,
      status: "CONFIG_ERROR",
      response: "",
      exitCode: null,
      error: "conversationId must not contain NUL characters",
    };
  }

  const autonomy: AcpAutonomy = options.autonomy ?? "safe";
  const mode: AcpRunMode = options.mode ?? "plan";
  const model = options.model ?? config.defaultModel;
  const effort: AcpEffort | undefined = options.effort;
  const turnLimitSec = effectiveTurnSeconds(options.timeoutSec);
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;

  const permissionRules = loadPermissionRules(config.permissionSettingsPath);
  let warnings: string[] = [];
  if (autonomy !== "full") {
    warnings = preflightWarnings(
      options.prompt,
      permissionRules,
      FIXED_DENY_RULES,
    );
    if (config.guard) {
      const status = checkGuardOnce(config.hooksPath);
      if (status !== "installed") {
        warnings.push(
          `agy-orch-mcp guard hook is ${status}; run \`agy-orch-mcp --install-guard\` to enable command guarding.`,
        );
      }
    }
  }
  if (!options.conversationId) {
    warnings.push(...auditWorkspaceHarness(options.workspace));
  }

  let runId = options.runId;
  const traceId = options.traceId ?? `tr_${randomUUID().slice(0, 8)}`;
  const wantsStore = Boolean(
    options.store && (options.returnMode === "digest" || options.runId),
  );
  if (wantsStore) {
    runId ??= `run_${randomUUID().slice(0, 12)}`;
    try {
      options.store!.initRun(runId, options.workspace);
    } catch {
      // ignore if already initialized
    }
  }

  let workerEnvInfo: {
    env: Record<string, string>;
    envProfileKey: string;
    workerEnvDir?: string;
  };
  try {
    workerEnvInfo = resolveWorkerEnv(
      autonomy,
      mode,
      options.workspace,
      config,
      pool,
    );
  } catch (error) {
    return {
      ok: false,
      status: "CONFIG_ERROR",
      response: "",
      exitCode: null,
      error: error instanceof Error ? error.message : String(error),
      ...(warnings.length ? { preflightWarnings: warnings } : {}),
      runId,
      traceId,
    };
  }

  if (workerEnvInfo.workerEnvDir) {
    const now = new Date();
    await utimes(workerEnvInfo.workerEnvDir, now, now).catch(() => {});
  }

  const startedAt = Date.now();
  const rawEvents: string[] = [];
  const rawStderr: string[] = [];

  const slotOutcome = await pool.runTurn(
    {
      lockKey: options.conversationId?.toLowerCase(),
      queueTimeoutMs: options.queueTimeoutMs,
      onQueued: options.onQueued,
      signal: options.signal,
    },
    async (turnContext): Promise<RunResult> => {
      let session: WarmSession | undefined;
      let reused = false;
      let unregisterActive: (() => void) | undefined;
      let unregisterHandlers: (() => void) | undefined;
      let unregisterStderr: (() => void) | undefined;
      let evictSessionOnRelease = false;

      let timedOut = false;
      let canceled = false;
      let promptResult: AcpSessionPromptResult | undefined;
      let caughtError: unknown;
      let workerExitCode: number | null = null;
      let stderrTail = "";

      const turnStartedAt = Date.now();
      let ledger = new AcpLedger();

      try {
        const acquired = await pool.acquireSession({
          bin: config.bin,
          autonomy,
          env: workerEnvInfo.env,
          envProfileKey: workerEnvInfo.envProfileKey,
          workspace: options.workspace,
          conversationId: options.conversationId,
          additionalDirectories: options.additionalDirectories,
          processPerSession: config.acpProcessPerSession,
          maxBufferBytes: config.maxBufferBytes,
          workerEnvDir: workerEnvInfo.workerEnvDir,
        });
        session = acquired.session;
        reused = acquired.reused;

        const client = session.client;
        const sessionId = session.sessionId;
        turnContext.setLockKey(sessionId.toLowerCase());
        unregisterActive = turnContext.registerActiveSession(client, sessionId);

        unregisterStderr = client.addStderrListener((chunk) => {
          if (wantsStore) rawStderr.push(chunk);
        });

        ledger = new AcpLedger({
          baselineUsedTokens: session.lastKnownContextUsed,
        });

        if (options.signal?.aborted) {
          canceled = true;
        } else {
          // Live-verified v1.5.21 quirks:
          // 1) After session/close -> session/resume, mode resets to "default":
          //    always explicitly apply mode after EVERY session/new and session/resume,
          //    and on warm session reuse if changed.
          // 2) Apply session/set_model FIRST, then session/set_config_option("thought_level")
          //    ONLY if an explicit effort override was provided.
          if (!reused) {
            await client.sessionSetMode(sessionId, mode);
            session.lastMode = mode;

            if (model) {
              await client.sessionSetModel(sessionId, model);
              session.lastModel = model;
              session.lastEffort = undefined;
            }
            if (effort) {
              await client.sessionSetConfigOption(
                sessionId,
                "thought_level",
                effort,
              );
              session.lastEffort = effort;
            }
          } else {
            if (mode !== session.lastMode) {
              await client.sessionSetMode(sessionId, mode);
              session.lastMode = mode;
            }
            if (model && model !== session.lastModel) {
              await client.sessionSetModel(sessionId, model);
              session.lastModel = model;
              session.lastEffort = undefined;
              if (effort) {
                await client.sessionSetConfigOption(
                  sessionId,
                  "thought_level",
                  effort,
                );
                session.lastEffort = effort;
              }
            } else if (effort && effort !== session.lastEffort) {
              await client.sessionSetConfigOption(
                sessionId,
                "thought_level",
                effort,
              );
              session.lastEffort = effort;
            } else if (!effort && session.lastEffort !== undefined && model) {
              await client.sessionSetModel(sessionId, model);
              session.lastEffort = undefined;
            }
          }

          let lastProgress = 0;
          unregisterHandlers = client.registerSessionHandlers(sessionId, {
            onUpdate: (update) => {
              if (wantsStore) {
                rawEvents.push(`${JSON.stringify({ sessionId, update })}\n`);
              }
              const updateKind = ledger.pushUpdate(update);
              const latestMode = ledger.latestModeId();
              if (
                latestMode === "default" ||
                latestMode === "plan" ||
                latestMode === "accept-edits" ||
                latestMode === "auto"
              ) {
                session!.lastMode = latestMode;
              }
              const latestUsed = ledger.latestContextUsed();
              if (latestUsed !== undefined) {
                session!.lastKnownContextUsed = latestUsed;
              }
              if (
                (updateKind === "thought" ||
                  updateKind === "tool" ||
                  updateKind === "message") &&
                Date.now() - lastProgress >= 1_000
              ) {
                lastProgress = Date.now();
                options.onProgress?.("Antigravity is processing the task");
              }
            },
            onPermissionRequest: (params) =>
              decidePermission(params, autonomy, mode, ledger, permissionRules),
          });

          let turnTimer: NodeJS.Timeout | undefined;
          let graceTimer: NodeJS.Timeout | undefined;

          const triggerCancel = () => {
            if (!client.isAlive()) return;
            client.sessionCancel(sessionId);
            if (!graceTimer) {
              graceTimer = setTimeout(() => {
                evictSessionOnRelease = true;
                void pool.evictAndKillWorker(client);
              }, cancelGraceMs);
              graceTimer.unref?.();
            }
          };

          const onAbort = () => {
            if (canceled || timedOut) return;
            canceled = true;
            triggerCancel();
          };

          options.signal?.addEventListener("abort", onAbort, { once: true });
          if (options.signal?.aborted) {
            onAbort();
          } else {
            turnTimer = setTimeout(() => {
              if (timedOut || canceled) return;
              timedOut = true;
              triggerCancel();
            }, turnLimitSec * 1_000);
            turnTimer.unref?.();
          }

          try {
            promptResult = await client.sessionPrompt(
              sessionId,
              options.prompt,
            );
            ledger.pushPromptResult(promptResult);
          } finally {
            if (turnTimer) clearTimeout(turnTimer);
            if (graceTimer) clearTimeout(graceTimer);
            options.signal?.removeEventListener("abort", onAbort);
          }
        }

        stderrTail = client.getStderrTail();
        workerExitCode = client.getExitCode();
      } catch (error) {
        caughtError = error;
        if (error instanceof AcpOutputLimitError) {
          evictSessionOnRelease = true;
        }
        if (session) {
          stderrTail = session.client.getStderrTail();
          workerExitCode = session.client.getExitCode();
          if (!session.client.isAlive()) {
            evictSessionOnRelease = true;
          }
        } else if (error instanceof AcpTransportError) {
          stderrTail = error.stderr;
          workerExitCode = error.exitCode;
        }
      } finally {
        if (workerEnvInfo.workerEnvDir) {
          const now = new Date();
          await utimes(workerEnvInfo.workerEnvDir, now, now).catch(() => {});
        }
        unregisterHandlers?.();
        unregisterStderr?.();
        unregisterActive?.();
        if (session) {
          pool.releaseSession(session, { evict: evictSessionOnRelease });
        }
      }

      const turnSeconds = Math.round((Date.now() - turnStartedAt) / 100) / 10;
      const conversationId = session?.sessionId ?? options.conversationId;
      const responseText = ledger.responseText();
      const executorError = ledger.executorError();
      const verifiedCommands = ledger.commands();
      const verifiedOutputs =
        verifiedCommands.length > 0 ? verifiedCommands : undefined;

      const deniedActionsList = ledger.deniedActions();
      const transcriptDenied =
        (deniedActionsList.length > 0 || ledger.deniedCommands().length > 0) &&
        conversationId
          ? readDeniedCommands(conversationId, turnStartedAt)
          : [];
      const mergedDenied = [
        ...new Set([...ledger.deniedCommands(), ...transcriptDenied]),
      ];
      const deniedCommands = mergedDenied.length > 0 ? mergedDenied : undefined;
      const deniedActions =
        deniedActionsList.length > 0 ? deniedActionsList : undefined;

      let status: string;
      let error: string | undefined;
      let stoppedEarly = false;
      const stopProblem = describeStop(promptResult?.stopReason ?? "end_turn");

      if (timedOut) {
        status = "TIMEOUT";
        stoppedEarly = true;
        error = `Turn reached the ${turnLimitSec}-second cap. Resume with antigravity_continue using conversation_id; partial_response, verified_outputs and workspace_changes show where it stopped.`;
      } else if (canceled) {
        status = "CANCELED";
        error = "Request canceled";
      } else if (caughtError !== undefined) {
        if (caughtError instanceof AcpSpawnError) {
          status = "SPAWN_ERROR";
          error = caughtError.message;
        } else if (caughtError instanceof AcpOutputLimitError) {
          status = "OUTPUT_LIMIT";
          error = caughtError.message;
        } else if (isSessionNotFoundError(caughtError)) {
          status = "CONVERSATION_NOT_FOUND";
          error = `Conversation "${options.conversationId ?? conversationId ?? ""}" was not found. Start a fresh conversation with antigravity_run.`;
        } else if (caughtError instanceof AcpRpcError) {
          status = "ERROR";
          error = caughtError.message;
        } else {
          status = "ERROR";
          error =
            caughtError instanceof Error
              ? caughtError.message
              : String(caughtError);
        }
      } else if (executorError !== undefined) {
        status = "ERROR";
        error = executorError;
      } else if (stopProblem) {
        ({ status, error, resumable: stoppedEarly } = stopProblem);
      } else if (ledger.hasDenials()) {
        status = "PERMISSION_DENIED";
        error = deniedGuidance(deniedCommands, deniedActions);
      } else if (!responseText.trim()) {
        status = "EMPTY_RESPONSE";
        error =
          "agy reported success with an empty response. Review the conversation before retrying; the task may have had side effects.";
      } else {
        status = "SUCCESS";
      }

      const resumable = stoppedEarly && conversationId ? true : undefined;

      let partialResponse: string | undefined;
      let workspaceChanges: string[] | undefined;
      if (
        stoppedEarly ||
        status === "PERMISSION_DENIED" ||
        status === "EMPTY_RESPONSE"
      ) {
        partialResponse = responseText.trim()
          ? responseText
          : conversationId
            ? readLastPlannerText(conversationId, turnStartedAt)
            : undefined;
        workspaceChanges = await readWorkspaceChanges(options.workspace);
      }

      const usage = ledger.usage();
      const turnTokens = ledger.turnTokens();
      const queueWaitSeconds =
        turnContext.queuedMs !== undefined
          ? turnContext.queuedMs / 1_000
          : undefined;

      let recoveryPointer: RunResult["recoveryPointer"];
      let artifacts: RunResult["artifacts"];
      const rawTranscriptText =
        rawEvents.length > 0 ? rawEvents.join("") : responseText;

      if (wantsStore && runId && options.store) {
        try {
          const stdoutArt = options.store.saveArtifact({
            runId,
            kind: "stdout",
            relativePath: "stdout.log",
            content: rawTranscriptText,
          });
          const stderrArt = options.store.saveArtifact({
            runId,
            kind: "stderr",
            relativePath: "stderr.log",
            content: rawStderr.length > 0 ? rawStderr.join("") : stderrTail,
          });
          artifacts = [
            {
              id: stdoutArt.id,
              kind: stdoutArt.kind,
              byte_size: stdoutArt.byte_size,
              sha256: stdoutArt.sha256,
            },
            {
              id: stderrArt.id,
              kind: stderrArt.kind,
              byte_size: stderrArt.byte_size,
              sha256: stderrArt.sha256,
            },
          ];

          const manifest = options.store.loadManifest(runId);
          if (manifest) {
            manifest.status = status === "SUCCESS" ? "succeeded" : "failed";
            manifest.updated_at = new Date().toISOString();
            options.store.saveManifest(manifest);
          }

          recoveryPointer = {
            run_id: runId,
            manifest_artifact_id: "manifest",
            digest_artifact_id: stdoutArt.id,
          };
        } catch {
          // ignore artifact save errors
        }
      }

      let finalResponse = responseText;
      if (options.returnMode === "digest" && runId) {
        const compactSummary =
          responseText.length > 500
            ? responseText.slice(0, 480) + "... [truncated in digest]"
            : responseText;

        let structuredContent: unknown;
        try {
          structuredContent = responseText
            ? JSON.parse(responseText)
            : undefined;
        } catch {
          structuredContent = undefined;
        }

        finalResponse = JSON.stringify({
          schema_version: "1",
          run_id: runId,
          trace_id: traceId,
          status: status === "SUCCESS" ? "succeeded" : "failed",
          summary: compactSummary || status,
          structured: structuredContent,
          raw_output_bytes: Buffer.byteLength(rawTranscriptText, "utf8"),
          recovery_pointer: recoveryPointer,
          artifacts,
        });
      }

      const exitCode = status === "SUCCESS" ? 0 : workerExitCode;

      return {
        ok: status === "SUCCESS" && !error,
        status,
        response: finalResponse,
        rawStdout: rawTranscriptText,
        error,
        exitCode,
        conversationId,
        ...(resumable !== undefined ? { resumable } : {}),
        ...(deniedActions ? { deniedActions } : {}),
        ...(deniedCommands?.length ? { deniedCommands } : {}),
        ...(verifiedOutputs ? { verifiedOutputs } : {}),
        ...(partialResponse ? { partialResponse } : {}),
        ...(workspaceChanges ? { workspaceChanges } : {}),
        ...(warnings.length ? { preflightWarnings: warnings } : {}),
        ...(queueWaitSeconds !== undefined ? { queueWaitSeconds } : {}),
        ...(usage ? { usage } : {}),
        turnSeconds,
        ...(turnTokens !== undefined ? { turnTokens } : {}),
        stderr: stderrTail,
        runId,
        traceId,
        recoveryPointer,
        artifacts,
      };
    },
  );

  if (!slotOutcome.ok) {
    const turnSeconds = Math.round((Date.now() - startedAt) / 100) / 10;
    return {
      ok: false,
      status: slotOutcome.failure,
      response: "",
      exitCode: null,
      error: slotOutcome.error,
      conversationId: options.conversationId,
      ...(warnings.length ? { preflightWarnings: warnings } : {}),
      ...(slotOutcome.queuedMs !== undefined
        ? { queueWaitSeconds: slotOutcome.queuedMs / 1_000 }
        : {}),
      turnSeconds,
      runId,
      traceId,
    };
  }

  return slotOutcome.value;
}
