import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import * as z from "zod/v4";
import { errorCode } from "../errors.js";

export const ACP_PROTOCOL_VERSION = 1 as const;

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
export const ACP_AUTH_REQUIRED = -32000;
export const ACP_SESSION_NOT_FOUND = -32002;

export type JsonRpcId = number | string;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type JsonRpcMessage =
  JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export type AcpMode = "default" | "plan" | "accept-edits" | "auto";
export type AcpRunMode = "plan" | "accept-edits" | "auto";
export type AcpEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type AcpAutonomy = "safe" | "sandbox" | "full";

export interface AcpClientInfo {
  name: string;
  version: string;
}

export interface AcpInitializeParams {
  protocolVersion: typeof ACP_PROTOCOL_VERSION;
  clientCapabilities: Record<string, never>;
  clientInfo: AcpClientInfo;
}

export const acpInitializeResultSchema = z.object({
  protocolVersion: z.number(),
  agentInfo: z
    .object({ name: z.string().optional(), version: z.string().optional() })
    .optional()
    .catch(undefined),
});

export type AcpInitializeResult = z.infer<typeof acpInitializeResultSchema>;

export interface AcpSessionNewParams {
  cwd: string;
  mcpServers: unknown[];
  additionalDirectories?: string[];
}

export interface AcpSessionResumeParams {
  sessionId: string;
  cwd: string;
  mcpServers: unknown[];
}

export interface AcpSessionLoadParams {
  sessionId: string;
  cwd: string;
  mcpServers: unknown[];
}

export interface AcpSessionCloseParams {
  sessionId: string;
}

/** Mode and model only spare a redundant call, so a malformed one is dropped. */
const acpSessionStateSchema = z.object({
  models: z
    .object({ currentModelId: z.string().optional() })
    .optional()
    .catch(undefined),
  modes: z
    .object({ currentModeId: z.string().optional() })
    .optional()
    .catch(undefined),
});

export const acpNewSessionResultSchema = acpSessionStateSchema.extend({
  sessionId: z.string().min(1),
});

export type AcpNewSessionResult = z.infer<typeof acpNewSessionResultSchema>;

/** The client already knows the id here, so ACP lets the agent omit it. */
export const acpReopenedSessionResultSchema = z.preprocess(
  (value) => value ?? {},
  acpSessionStateSchema.extend({ sessionId: z.string().min(1).optional() }),
);

export type AcpReopenedSessionResult = z.infer<
  typeof acpReopenedSessionResultSchema
>;

export interface AcpPromptTextBlock {
  type: "text";
  text: string;
}

export interface AcpSessionPromptParams {
  sessionId: string;
  prompt: AcpPromptTextBlock[];
}

export const acpSessionPromptResultSchema = z.object({
  stopReason: z
    .enum([
      "end_turn",
      "max_tokens",
      "max_turn_requests",
      "refusal",
      "cancelled",
    ])
    .optional(),
  usage: z.record(z.string(), z.unknown()).optional().catch(undefined),
});

export type AcpSessionPromptResult = z.infer<
  typeof acpSessionPromptResultSchema
>;

export type AcpStopReason = NonNullable<AcpSessionPromptResult["stopReason"]>;

export type AcpPermissionOptionKind =
  "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface AcpPermissionOption {
  optionId: string;
  kind: AcpPermissionOptionKind | string;
  name?: string;
}

export interface AcpPermissionToolCall {
  toolCallId?: string;
  title?: string;
  kind?: string;
  name?: string;
  status?: string;
  rawInput?: unknown;
  [key: string]: unknown;
}

export interface AcpRequestPermissionParams {
  sessionId?: string;
  toolCall?: AcpPermissionToolCall;
  title?: string;
  options?: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

/**
 * ACP v1 uses a double-nested `outcome` object in `session/request_permission`
 * replies: `{ outcome: { outcome: "selected", optionId } }` or
 * `{ outcome: { outcome: "cancelled" } }`.
 */
export interface AcpRequestPermissionResult {
  outcome: AcpPermissionOutcome;
}

export interface AcpSessionUpdateParams {
  sessionId?: string;
  update?: Record<string, unknown>;
}

export function selectPermissionOutcome(
  optionId: string,
): AcpRequestPermissionResult {
  return { outcome: { outcome: "selected", optionId } };
}

export function cancelPermissionOutcome(): AcpRequestPermissionResult {
  return { outcome: { outcome: "cancelled" } };
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly method: string;
  readonly data?: unknown;

  constructor(code: number, message: string, method: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.method = method;
    this.data = data;
  }
}

export function isAuthRequiredError(error: unknown): boolean {
  return (
    error instanceof AcpRpcError &&
    (error.code === ACP_AUTH_REQUIRED ||
      /authentication required/i.test(error.message))
  );
}

const MISSING_SESSION_MESSAGE =
  /failed to read session|session not found|conversation\s+["']?[^"'\s]+["']?\s+not found/i;

/**
 * Classifies missing-session errors across `agy acp` v1.5.21 methods:
 * - `session/load` returns `-32002` ("Session not found: <id>")
 * - `session/resume` returns `-32603` ("Failed to read session <id>; ...")
 */
export function isSessionNotFoundError(error: unknown): boolean {
  if (!(error instanceof AcpRpcError)) return false;
  if (error.code === ACP_SESSION_NOT_FOUND) return true;
  if (
    error.code === RPC_INTERNAL_ERROR &&
    MISSING_SESSION_MESSAGE.test(error.message)
  ) {
    return true;
  }
  return false;
}

export function isInvalidParamsError(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === RPC_INVALID_PARAMS;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "number" || typeof value === "string";
}

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  const obj = asRecord(value);
  return Boolean(
    obj &&
    typeof obj.method === "string" &&
    obj.method.length > 0 &&
    isJsonRpcId(obj.id),
  );
}

export function isJsonRpcNotification(
  value: unknown,
): value is JsonRpcNotification {
  const obj = asRecord(value);
  return Boolean(
    obj &&
    typeof obj.method === "string" &&
    obj.method.length > 0 &&
    obj.id === undefined,
  );
}

export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  const obj = asRecord(value);
  if (!obj || typeof obj.method === "string" || !isJsonRpcId(obj.id)) {
    return false;
  }
  return "result" in obj || "error" in obj;
}

/** Reads the `error` member of a response; `null` or absent means success. */
export function readJsonRpcError(
  response: JsonRpcResponse,
): JsonRpcErrorObject | undefined {
  const raw: unknown = "error" in response ? response.error : undefined;
  if (raw === undefined || raw === null) return undefined;
  const error = asRecord(raw);
  return {
    code: typeof error?.code === "number" ? error.code : RPC_INTERNAL_ERROR,
    message:
      typeof error?.message === "string"
        ? error.message
        : typeof raw === "string"
          ? raw
          : JSON.stringify(raw),
    data: error?.data,
  };
}

export function serializeJsonRpc(message: JsonRpcMessage): string {
  return `${JSON.stringify(message)}\n`;
}

export interface NdjsonLineParserOptions {
  maxLineBytes?: number;
  onMessage: (message: Record<string, unknown>, rawLine: string) => void;
  onInvalidLine?: (line: string) => void;
  onLineTooLong?: (byteLength: number) => void;
}

/**
 * Line-buffered NDJSON parser tolerant of chunk splits, CRLF endings,
 * empty lines, and stray non-JSON diagnostic lines on stdout.
 */
export class NdjsonLineParser {
  private buffer = "";
  private droppingOversizedLine = false;
  private readonly maxLineBytes: number;
  private readonly onMessage: (
    message: Record<string, unknown>,
    rawLine: string,
  ) => void;
  private readonly onInvalidLine?: (line: string) => void;
  private readonly onLineTooLong?: (byteLength: number) => void;

  constructor(options: NdjsonLineParserOptions) {
    this.maxLineBytes = options.maxLineBytes ?? 32 * 1024 * 1024;
    this.onMessage = options.onMessage;
    this.onInvalidLine = options.onInvalidLine;
    this.onLineTooLong = options.onLineTooLong;
  }

  push(chunk: string): void {
    if (!chunk) return;
    let offset = 0;
    while (offset < chunk.length) {
      const nl = chunk.indexOf("\n", offset);
      if (nl < 0) {
        const tail = chunk.slice(offset);
        if (!this.droppingOversizedLine) {
          if (
            Buffer.byteLength(this.buffer, "utf8") +
              Buffer.byteLength(tail, "utf8") >
            this.maxLineBytes
          ) {
            const totalBytes =
              Buffer.byteLength(this.buffer, "utf8") +
              Buffer.byteLength(tail, "utf8");
            this.buffer = "";
            this.droppingOversizedLine = true;
            this.onLineTooLong?.(totalBytes);
          } else {
            this.buffer += tail;
          }
        }
        break;
      }

      const segment = chunk.slice(offset, nl);
      offset = nl + 1;
      if (this.droppingOversizedLine) {
        this.droppingOversizedLine = false;
        this.buffer = "";
        continue;
      }

      const line = (this.buffer + segment).replace(/\r$/, "");
      this.buffer = "";
      this.processLine(line);
    }
  }

  flush(): void {
    if (this.droppingOversizedLine) {
      this.droppingOversizedLine = false;
      this.buffer = "";
      return;
    }
    const line = this.buffer.replace(/\r$/, "");
    this.buffer = "";
    if (line.length > 0) {
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
      this.onLineTooLong?.(Buffer.byteLength(line, "utf8"));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.onInvalidLine?.(line);
      return;
    }
    const obj = asRecord(parsed);
    if (!obj) {
      this.onInvalidLine?.(line);
      return;
    }
    this.onMessage(obj, trimmed);
  }
}

/**
 * Ensures `dirPath` exists as a private (`0o700`), non-symlink directory owned
 * by the current POSIX user. Throws fail-closed if tampered.
 */
export function ensureSecureDir(dirPath: string): string {
  if (!dirPath || dirPath.includes("\0")) {
    throw new Error("Invalid directory path");
  }
  const resolved = path.resolve(dirPath);
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const st = lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(
      `Refusing insecure non-directory or symlink path: ${resolved}`,
    );
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(
      `Refusing directory not owned by current user: ${resolved}`,
    );
  }
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    chmodSync(resolved, 0o700);
  }
  return resolved;
}

/**
 * Resolves a per-user `0o700` temp directory under `os.tmpdir()` verified
 * against symlinks and foreign ownership.
 */
export function resolveAcpTempBase(baseTempDir = os.tmpdir()): string {
  const uid =
    typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const base = path.join(baseTempDir, `agy-orch-acp-${uid}`);
  return ensureSecureDir(base);
}

export function resolveAcpTempSubdir(
  subdir: string,
  baseTempDir = os.tmpdir(),
): string {
  if (
    !subdir ||
    subdir === "." ||
    subdir === ".." ||
    subdir.includes("/") ||
    subdir.includes("\\") ||
    subdir.includes("\0")
  ) {
    throw new Error(`Invalid ACP temp subdir: ${subdir}`);
  }
  const base = resolveAcpTempBase(baseTempDir);
  return ensureSecureDir(path.join(base, subdir));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

/**
 * Prunes orphaned dead-PID ACP env dirs and log files under `<tmp>/agy-orch-acp-<uid>`
 * without creating directories when absent. Refuses symlinks and foreign-owned dirs.
 */
export function pruneOrphanAcpTempDirs(baseTempDir = os.tmpdir()): void {
  const uid =
    typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const base = path.resolve(path.join(baseTempDir, `agy-orch-acp-${uid}`));
  if (!existsSync(base)) return;

  let baseStat;
  try {
    baseStat = lstatSync(base);
  } catch {
    return;
  }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) return;
  if (
    typeof process.getuid === "function" &&
    baseStat.uid !== process.getuid()
  ) {
    return;
  }

  for (const [subdir, pattern] of [
    ["env", /^acp-(\d+)-/],
    ["logs", /^acp-(\d+)-/],
  ] as const) {
    const dir = path.join(base, subdir);
    if (!existsSync(dir)) continue;
    let dirStat;
    try {
      dirStat = lstatSync(dir);
    } catch {
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const match = pattern.exec(entry.name);
      if (!match?.[1]) continue;
      const pid = Number.parseInt(match[1], 10);
      if (isPidAlive(pid)) continue;
      try {
        rmSync(path.join(dir, entry.name), { recursive: true, force: true });
      } catch {
        // Best-effort orphan cleanup.
      }
    }
  }
}
