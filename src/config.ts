import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { IsolationMode } from "./isolation.js";
import { validateModelSlug } from "./policy.js";

import type { ServerLimits } from "./domain/limits.js";
import { DEFAULT_SERVER_LIMITS } from "./domain/limits.js";

export type ToolSurface = "all" | "batch";
export type TransportMode = "cli" | "acp";

export const DEFAULT_MODEL = "gemini-4-neon-high";
export const DEFAULT_SUBAGENT_MODEL = "gemini-4-hydrogen-high";
export const DEFAULT_REASONING_MODEL = "gemini-4-neon-xhigh";

export interface Config {
  bin: string;
  defaultWorkspace: string;
  allowedRoot?: string;
  defaultModel?: string;
  subagentModel?: string;
  fastModel?: string;
  reasoningModel?: string;
  transport: TransportMode;
  acpIdleTimeoutSec: number;
  maxOutputChars: number;
  maxBufferBytes: number;
  maxConcurrent: number;
  contextRotateTokens: number;
  allowFullAutonomy: boolean;
  stateHome: string;
  storageDir?: string;
  limits: ServerLimits;
  enableFetch: boolean;
  enableBatch: boolean;
  toolSurface: ToolSurface;
  guard: boolean;
  envIsolation: IsolationMode;
  tasks: boolean;
  envRoot: string;
  cacheRoot: string;
  envTtlHours: number;
}

function directory(value: string): string {
  const resolved = path.resolve(value);
  try {
    const real = realpathSync(resolved);
    if (statSync(real).isDirectory()) return real;
  } catch {
    // Report the setting, not a platform-specific filesystem stack trace.
  }
  throw new Error(`Workspace is not an accessible directory: ${resolved}`);
}

function integer(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): Config {
  const bin = env.AGY_MCP_BIN ?? "agy";
  if (!bin.trim() || bin !== bin.trim() || bin.includes("\0"))
    throw new Error("AGY_MCP_BIN must be an executable name or path");
  for (const key of [
    "AGY_MCP_DEFAULT_WORKSPACE",
    "AGY_MCP_ALLOWED_ROOT",
    "AGY_MCP_ENV_ROOT",
    "AGY_MCP_CACHE_ROOT",
    "AGY_MCP_STORAGE_DIR",
  ] as const) {
    if (env[key] !== undefined && (!env[key].trim() || env[key].includes("\0")))
      throw new Error(`${key} must not be blank`);
  }
  const transportRaw = env.AGY_MCP_TRANSPORT ?? "cli";
  if (transportRaw !== "cli" && transportRaw !== "acp") {
    throw new Error("AGY_MCP_TRANSPORT must be 'cli' or 'acp'");
  }
  const acpIdleTimeoutSec = integer(
    env,
    "AGY_MCP_ACP_IDLE_TIMEOUT_SEC",
    300,
    10,
    3_600,
  );
  const guardRaw = env.AGY_MCP_GUARD ?? "on";
  if (guardRaw !== "on" && guardRaw !== "off")
    throw new Error("AGY_MCP_GUARD must be 'on' or 'off'");
  const envIsolationRaw = env.AGY_MCP_ENV_ISOLATION ?? "full";
  if (
    envIsolationRaw !== "full" &&
    envIsolationRaw !== "install" &&
    envIsolationRaw !== "off"
  ) {
    throw new Error(
      "AGY_MCP_ENV_ISOLATION must be 'full', 'install', or 'off'",
    );
  }
  const tasksRaw = env.AGY_MCP_TASKS ?? "auto";
  if (tasksRaw !== "auto" && tasksRaw !== "off")
    throw new Error("AGY_MCP_TASKS must be 'auto' or 'off'");
  const stateHome =
    env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim()
      ? path.resolve(cwd, env.XDG_STATE_HOME)
      : path.join(homedir(), ".local", "state");
  const envRoot =
    env.AGY_MCP_ENV_ROOT !== undefined
      ? path.resolve(cwd, env.AGY_MCP_ENV_ROOT)
      : path.join(stateHome, "agy-orch", "env");
  const cacheRoot =
    env.AGY_MCP_CACHE_ROOT !== undefined
      ? path.resolve(cwd, env.AGY_MCP_CACHE_ROOT)
      : path.join(path.dirname(envRoot), "cache");
  const relCache = path.relative(envRoot, cacheRoot);
  if (
    relCache === "" ||
    (relCache !== ".." &&
      !relCache.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relCache))
  ) {
    throw new Error(
      `AGY_MCP_CACHE_ROOT must not equal or lie inside AGY_MCP_ENV_ROOT: ${cacheRoot}`,
    );
  }
  // Minimum 1 hour keeps cross-process GC safe: runAgy refreshes mtime at turn
  // start and end, so an in-flight directory is at most ~30 minutes old.
  const envTtlHours = integer(env, "AGY_MCP_ENV_TTL_HOURS", 24, 1, 720);
  const full = env.AGY_MCP_ALLOW_FULL_AUTONOMY ?? "false";
  if (full !== "true" && full !== "false")
    throw new Error("AGY_MCP_ALLOW_FULL_AUTONOMY must be true or false");
  const rawSurface = (
    env.AGY_MCP_TOOL_SURFACE ??
    env.AGY_MCP_TOOL_PROFILE ??
    "all"
  )
    .trim()
    .toLowerCase();
  if (
    rawSurface !== "all" &&
    rawSurface !== "batch" &&
    rawSurface !== "compat"
  ) {
    throw new Error("AGY_MCP_TOOL_SURFACE must be 'all', 'compat', or 'batch'");
  }
  const toolSurface: ToolSurface = rawSurface === "batch" ? "batch" : "all";
  const batchEnv = env.AGY_MCP_ENABLE_BATCH;
  if (batchEnv !== undefined && batchEnv !== "true" && batchEnv !== "false") {
    throw new Error("AGY_MCP_ENABLE_BATCH must be true or false");
  }
  const fetchEnv = env.AGY_MCP_ENABLE_FETCH;
  if (fetchEnv !== undefined && fetchEnv !== "true" && fetchEnv !== "false") {
    throw new Error("AGY_MCP_ENABLE_FETCH must be true or false");
  }

  const enableBatch =
    batchEnv !== undefined ? batchEnv === "true" : toolSurface === "batch";
  const enableFetch =
    fetchEnv !== undefined ? fetchEnv === "true" : toolSurface === "batch";

  if (toolSurface === "batch" && !enableBatch && !enableFetch) {
    throw new Error(
      "Contradictory configuration: AGY_MCP_TOOL_SURFACE 'batch' would publish neither tool when both batch and fetch are disabled",
    );
  }

  const maxConcurrent = integer(env, "AGY_MCP_MAX_CONCURRENT", 8, 1, 32);
  const subagentModel = validateModelSlug(
    env.AGY_MCP_SUBAGENT_MODEL ?? DEFAULT_SUBAGENT_MODEL,
    "AGY_MCP_SUBAGENT_MODEL",
  );

  const rawStorageDir =
    env.AGY_MCP_STORAGE_DIR ??
    (env.AGY_ORCH_STORAGE_DIR && env.AGY_ORCH_STORAGE_DIR.trim()
      ? env.AGY_ORCH_STORAGE_DIR
      : undefined);
  if (rawStorageDir?.includes("\0")) {
    throw new Error("AGY_ORCH_STORAGE_DIR must not contain NUL");
  }

  const config: Config = {
    bin: bin.includes("/") || bin.includes("\\") ? path.resolve(cwd, bin) : bin,
    defaultWorkspace: directory(
      path.resolve(cwd, env.AGY_MCP_DEFAULT_WORKSPACE ?? "."),
    ),
    allowedRoot:
      env.AGY_MCP_ALLOWED_ROOT === undefined
        ? undefined
        : directory(path.resolve(cwd, env.AGY_MCP_ALLOWED_ROOT)),
    defaultModel: validateModelSlug(
      env.AGY_MCP_DEFAULT_MODEL ?? DEFAULT_MODEL,
      "AGY_MCP_DEFAULT_MODEL",
    ),
    subagentModel,
    fastModel: validateModelSlug(
      env.AGY_MCP_FAST_MODEL ?? subagentModel,
      "AGY_MCP_FAST_MODEL",
    ),
    reasoningModel: validateModelSlug(
      env.AGY_MCP_REASONING_MODEL ?? DEFAULT_REASONING_MODEL,
      "AGY_MCP_REASONING_MODEL",
    ),
    transport: transportRaw,
    acpIdleTimeoutSec,
    maxOutputChars: integer(
      env,
      "AGY_MCP_MAX_OUTPUT_CHARS",
      40_000,
      1_024,
      1_000_000,
    ),
    maxBufferBytes: integer(
      env,
      "AGY_MCP_MAX_BUFFER_BYTES",
      8_388_608,
      1_024,
      67_108_864,
    ),
    maxConcurrent,
    // No published degradation threshold exists for agy; long refactoring
    // sessions started hallucinating around 3M cumulative tokens.
    contextRotateTokens: integer(
      env,
      "AGY_MCP_CONTEXT_ROTATE_TOKENS",
      2_000_000,
      1,
      1_000_000_000,
    ),
    allowFullAutonomy: full === "true",
    stateHome,
    storageDir: rawStorageDir ? path.resolve(cwd, rawStorageDir) : undefined,
    limits: {
      ...DEFAULT_SERVER_LIMITS,
      maxParallelism: Math.min(16, maxConcurrent),
    },
    enableFetch,
    enableBatch,
    toolSurface,
    guard: guardRaw === "on",
    envIsolation: envIsolationRaw,
    tasks: tasksRaw === "auto",
    envRoot,
    cacheRoot,
    envTtlHours,
  };
  resolveWorkspace(undefined, config);
  return config;
}

export function resolveWorkspace(
  input: string | undefined,
  config: Config,
): string {
  if (input !== undefined && !path.isAbsolute(input))
    throw new Error("workspace must be an absolute path");
  const workspace = directory(input ?? config.defaultWorkspace);
  if (config.allowedRoot) {
    const relative = path.relative(config.allowedRoot, workspace);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(
        `Workspace is outside AGY_MCP_ALLOWED_ROOT: ${workspace}`,
      );
    }
  }
  return workspace;
}
