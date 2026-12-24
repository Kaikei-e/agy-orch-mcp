import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import path from "node:path";
import type * as z from "zod/v4";
import { errorCode } from "../errors.js";
import { filterHostSessionEnv } from "../process.js";
import { version as pkgVersion } from "../version.js";
import {
  ACP_PROTOCOL_VERSION,
  AcpRpcError,
  NdjsonLineParser,
  RPC_METHOD_NOT_FOUND,
  acpInitializeResultSchema,
  acpNewSessionResultSchema,
  acpReopenedSessionResultSchema,
  acpSessionPromptResultSchema,
  asRecord,
  cancelPermissionOutcome,
  isAuthRequiredError,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  readJsonRpcError,
  resolveAcpTempSubdir,
  selectPermissionOutcome,
  serializeJsonRpc,
  type AcpAutonomy,
  type AcpClientInfo,
  type AcpInitializeResult,
  type AcpMode,
  type AcpNewSessionResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionPromptResult,
  type AcpReopenedSessionResult,
  type JsonRpcId,
} from "./protocol.js";

export class AcpSpawnError extends Error {
  readonly code = "SPAWN_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "AcpSpawnError";
  }
}

export class AcpTransportError extends Error {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;

  constructor(
    message: string,
    details: {
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: string;
    } = {},
  ) {
    super(message);
    this.name = "AcpTransportError";
    this.exitCode = details.exitCode ?? null;
    this.signal = details.signal ?? null;
    this.stderr = details.stderr ?? "";
  }
}

export class AcpOutputLimitError extends AcpTransportError {
  readonly byteLength: number;
  readonly maxLineBytes: number;

  constructor(
    byteLength: number,
    maxLineBytes: number,
    details: {
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: string;
    } = {},
  ) {
    super(
      `agy acp stdout frame exceeded max line limit (${byteLength} > ${maxLineBytes} bytes)`,
      details,
    );
    this.name = "AcpOutputLimitError";
    this.byteLength = byteLength;
    this.maxLineBytes = maxLineBytes;
  }
}

export interface AcpBuildArgsOptions {
  autonomy: AcpAutonomy;
  processPerSession?: boolean;
  logFile?: string;
  disableTelemetry?: boolean;
  addDirs?: string[];
}

export function buildAcpArgs(options: AcpBuildArgsOptions): string[] {
  const args = ["acp", "--stdio"];
  if (options.autonomy === "sandbox") {
    args.push("--sandbox");
  } else if (options.autonomy === "full") {
    args.push("--dangerously-skip-permissions");
  }
  if (options.processPerSession) {
    args.push("--process-per-session");
  }
  if (options.logFile) {
    if (options.logFile.includes("\0")) {
      throw new Error("ACP logFile must not contain NUL bytes");
    }
    args.push("--log-file", options.logFile);
  }
  if (options.disableTelemetry) {
    args.push("--disable-telemetry");
  }
  if (options.addDirs) {
    for (const dir of options.addDirs) {
      if (!dir || dir.includes("\0")) {
        throw new Error("ACP addDir must not be blank or contain NUL bytes");
      }
      args.push("--add-dir", dir);
    }
  }
  return args;
}

export type PermissionRequestHandler = (
  params: AcpRequestPermissionParams,
) => Promise<AcpRequestPermissionResult> | AcpRequestPermissionResult;

export interface SessionHandlers {
  onUpdate?: (update: Record<string, unknown>) => void;
  onPermissionRequest?: PermissionRequestHandler;
}

export interface AcpClientOptions {
  bin: string;
  cwd?: string;
  autonomy: AcpAutonomy;
  processPerSession?: boolean;
  logFile?: string;
  /** Base temp directory for auto-created ACP log files (defaults to os.tmpdir()). */
  tempBaseDir?: string;
  disableTelemetry?: boolean;
  addDirs?: string[];
  env?: Record<string, string>;
  clientInfo?: AcpClientInfo;
  controlTimeoutMs?: number;
  maxLineBytes?: number;
  maxStderrBytes?: number;
  onNotification?: (method: string, params: unknown) => void;
  onPermissionRequest?: PermissionRequestHandler;
  onUnexpectedExit?: (
    error: Error,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ) => void;
  onStderr?: (chunk: string) => void;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer?: NodeJS.Timeout;
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn(
        "taskkill",
        ["/pid", String(child.pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true },
      );
      killer.on("error", () => {
        child.kill(signal);
      });
    } else {
      process.kill(-child.pid, signal);
    }
  } catch (error) {
    if (errorCode(error) !== "ESRCH") {
      try {
        child.kill(signal);
      } catch {
        /* ignore */
      }
    }
  }
}

function defaultFailClosedPermission(
  params: AcpRequestPermissionParams,
): AcpRequestPermissionResult {
  const rejectOnce = params.options?.find((opt) => opt.kind === "reject_once");
  return rejectOnce
    ? selectPermissionOutcome(rejectOnce.optionId)
    : cancelPermissionOutcome();
}

export class AcpClient {
  private readonly options: AcpClientOptions;
  private readonly effectiveEnv: NodeJS.ProcessEnv;
  private readonly controlTimeoutMs: number;
  private readonly maxStderrBytes: number;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly sessionHandlers = new Map<string, SessionHandlers>();
  private readonly notificationListeners = new Set<
    (method: string, params: unknown) => void
  >();
  private readonly stderrListeners = new Set<(chunk: string) => void>();

  private child?: ChildProcess;
  private parser?: NdjsonLineParser;
  private initializeResult?: AcpInitializeResult;
  private nextId = 1;
  private alive = false;
  private connected = false;
  private closing = false;
  private authAttempted = false;
  private stderrTail = "";
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private ownedLogFile?: string;
  private exitPromise?: Promise<void>;
  private resolveExit?: () => void;
  private closePromise?: Promise<void>;

  constructor(options: AcpClientOptions) {
    if (!options.bin || options.bin.includes("\0")) {
      throw new Error("AcpClient bin must be a non-empty path without NUL");
    }
    if (options.cwd !== undefined && options.cwd.includes("\0")) {
      throw new Error("AcpClient cwd must not contain NUL");
    }
    this.options = options;
    this.controlTimeoutMs = options.controlTimeoutMs ?? 30_000;
    this.maxStderrBytes = options.maxStderrBytes ?? 8_192;
    this.effectiveEnv = {
      ...filterHostSessionEnv(process.env),
      ...options.env,
      NO_COLOR: "1",
    };
  }

  isAlive(): boolean {
    return this.alive && !this.closing;
  }

  getPid(): number | undefined {
    return this.child?.pid;
  }

  getExitCode(): number | null {
    return this.exitCode;
  }

  getStderrTail(): string {
    return this.stderrTail;
  }

  getInitializeResult(): AcpInitializeResult | undefined {
    return this.initializeResult;
  }

  getOwnedLogFile(): string | undefined {
    return this.ownedLogFile;
  }

  addNotificationListener(
    listener: (method: string, params: unknown) => void,
  ): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  addStderrListener(listener: (chunk: string) => void): () => void {
    this.stderrListeners.add(listener);
    return () => {
      this.stderrListeners.delete(listener);
    };
  }

  registerSessionHandlers(
    sessionId: string,
    handlers: SessionHandlers,
  ): () => void {
    this.sessionHandlers.set(sessionId, handlers);
    return () => {
      if (this.sessionHandlers.get(sessionId) === handlers) {
        this.sessionHandlers.delete(sessionId);
      }
    };
  }

  async connect(): Promise<AcpInitializeResult> {
    if (this.child) {
      if (this.initializeResult) return this.initializeResult;
      throw new Error("AcpClient.connect() already called");
    }

    let logFile = this.options.logFile;
    if (!logFile) {
      const logDir = resolveAcpTempSubdir("logs", this.options.tempBaseDir);
      logFile = path.join(
        logDir,
        `acp-${process.pid}-${randomUUID().slice(0, 8)}.log`,
      );
      this.ownedLogFile = logFile;
    }

    const args = buildAcpArgs({
      autonomy: this.options.autonomy,
      processPerSession: this.options.processPerSession,
      logFile,
      disableTelemetry: this.options.disableTelemetry,
      addDirs: this.options.addDirs,
    });

    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });

    let child: ChildProcess;
    try {
      child = spawn(this.options.bin, args, {
        cwd: this.options.cwd ?? process.cwd(),
        env: this.effectiveEnv,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      this.cleanupOwnedLogFile();
      throw new AcpSpawnError(
        `Could not start ${this.options.bin}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    this.child = child;
    this.alive = true;

    this.parser = new NdjsonLineParser({
      maxLineBytes: this.options.maxLineBytes,
      onMessage: (message) => {
        this.handleIncomingMessage(message);
      },
      onInvalidLine: () => {
        // Ignore stray non-JSON diagnostic lines on stdout safely.
      },
      onLineTooLong: (byteLength) => {
        const limit = this.options.maxLineBytes ?? 32 * 1024 * 1024;
        const err = new AcpOutputLimitError(byteLength, limit, {
          exitCode: this.exitCode,
          signal: this.exitSignal,
          stderr: this.stderrTail,
        });
        this.alive = false;
        this.rejectAllPending(err);
        if (!this.closing) {
          this.options.onUnexpectedExit?.(err, this.exitCode, this.exitSignal);
        }
        void this.kill();
      },
    });

    child.stdin!.on("error", () => {
      // Prevent uncaught EPIPE/ERR_STREAM_DESTROYED if child exits mid-write.
    });

    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      this.parser?.push(chunk);
    });
    child.stdout!.on("end", () => {
      this.parser?.flush();
    });

    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-this.maxStderrBytes);
      this.options.onStderr?.(chunk);
      for (const listener of this.stderrListeners) {
        try {
          listener(chunk);
        } catch {
          /* ignore listener errors */
        }
      }
    });

    let settledExit = false;
    let forceCloseTimer: NodeJS.Timeout | undefined;
    const handleTermination = (
      err: Error,
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      if (settledExit) return;
      settledExit = true;
      if (forceCloseTimer) {
        clearTimeout(forceCloseTimer);
        forceCloseTimer = undefined;
      }
      this.alive = false;
      this.exitCode = code;
      this.exitSignal = signal;
      this.parser?.flush();
      this.rejectAllPending(err);
      this.cleanupOwnedLogFile();
      this.resolveExit?.();
      if (!this.closing && this.connected) {
        this.options.onUnexpectedExit?.(err, code, signal);
      }
    };

    const makeExitError = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      const detail =
        signal !== null
          ? `terminated by signal ${signal}`
          : `exited with code ${code ?? "unknown"}`;
      const tail = this.stderrTail.trim();
      return new AcpTransportError(
        `agy acp process ${detail}${tail ? `: ${tail.slice(-500)}` : ""}`,
        { exitCode: code, signal, stderr: this.stderrTail },
      );
    };

    child.on("error", (cause) => {
      const err = new AcpSpawnError(
        `Could not start ${this.options.bin}: ${cause.message}. Install agy or set AGY_MCP_BIN to its executable path.`,
      );
      handleTermination(err, null, null);
    });

    child.on("exit", (code, signal) => {
      this.exitCode = code;
      this.exitSignal = signal;
      this.alive = false;
      if (this.closing) {
        handleTermination(makeExitError(code, signal), code, signal);
        return;
      }
      // Allow stdout/stderr to finish draining before rejecting pending requests,
      // while guarding against grandchildren keeping stdio open.
      forceCloseTimer = setTimeout(() => {
        this.destroyStreams(child);
        handleTermination(makeExitError(code, signal), code, signal);
      }, 200);
      forceCloseTimer.unref?.();
    });

    child.on("close", (code, signal) => {
      const finalCode = code ?? this.exitCode;
      const finalSignal = signal ?? this.exitSignal;
      handleTermination(
        makeExitError(finalCode, finalSignal),
        finalCode,
        finalSignal,
      );
    });

    try {
      const clientInfo = this.options.clientInfo ?? {
        name: "agy-orch-mcp",
        version: pkgVersion,
      };
      const result = await this.requestParsed(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo,
        },
        acpInitializeResultSchema,
      );
      this.initializeResult = result;
      this.connected = true;
      return result;
    } catch (error) {
      await this.kill();
      throw error;
    }
  }

  async authenticate(methodId: string): Promise<void> {
    await this.request("authenticate", { methodId }, this.controlTimeoutMs);
  }

  async sessionNew(params: {
    cwd: string;
    additionalDirectories?: string[];
  }): Promise<AcpNewSessionResult> {
    return this.withAuthRecovery(() =>
      this.requestParsed(
        "session/new",
        {
          cwd: params.cwd,
          mcpServers: [],
          ...(params.additionalDirectories?.length
            ? { additionalDirectories: params.additionalDirectories }
            : {}),
        },
        acpNewSessionResultSchema,
      ),
    );
  }

  async sessionResume(params: {
    sessionId: string;
    cwd: string;
  }): Promise<AcpReopenedSessionResult> {
    return this.withAuthRecovery(() =>
      this.requestParsed(
        "session/resume",
        {
          sessionId: params.sessionId,
          cwd: params.cwd,
          mcpServers: [],
        },
        acpReopenedSessionResultSchema,
      ),
    );
  }

  async sessionLoad(params: {
    sessionId: string;
    cwd: string;
  }): Promise<AcpReopenedSessionResult> {
    return this.withAuthRecovery(() =>
      this.requestParsed(
        "session/load",
        {
          sessionId: params.sessionId,
          cwd: params.cwd,
          mcpServers: [],
        },
        acpReopenedSessionResultSchema,
      ),
    );
  }

  async sessionClose(sessionId: string): Promise<void> {
    await this.request("session/close", { sessionId }, this.controlTimeoutMs);
  }

  async sessionSetMode(sessionId: string, modeId: AcpMode): Promise<void> {
    await this.request(
      "session/set_mode",
      { sessionId, modeId },
      this.controlTimeoutMs,
    );
  }

  async sessionSetModel(sessionId: string, modelId: string): Promise<void> {
    await this.request(
      "session/set_model",
      { sessionId, modelId },
      this.controlTimeoutMs,
    );
  }

  async sessionSetConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<unknown> {
    return this.request(
      "session/set_config_option",
      { sessionId, configId, value },
      this.controlTimeoutMs,
    );
  }

  async sessionPrompt(
    sessionId: string,
    text: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<AcpSessionPromptResult> {
    return this.requestParsed(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text }],
      },
      acpSessionPromptResultSchema,
      opts.timeoutMs ?? 0,
    );
  }

  /**
   * Sends `session/cancel` as a JSON-RPC notification (strictly NO `id`).
   */
  sessionCancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  private async requestParsed<S extends z.ZodType>(
    method: string,
    params: unknown,
    schema: S,
    timeoutMs = this.controlTimeoutMs,
  ): Promise<z.output<S>> {
    const parsed = schema.safeParse(
      await this.request(method, params, timeoutMs),
    );
    if (parsed.success) return parsed.data;
    const issues = parsed.error.issues
      .map((issue) => [...issue.path, issue.message].join(": "))
      .join("; ");
    throw new AcpTransportError(
      `agy acp returned an invalid ${method} result (${issues})`,
      {
        exitCode: this.exitCode,
        signal: this.exitSignal,
        stderr: this.stderrTail,
      },
    );
  }

  request(
    method: string,
    params?: unknown,
    timeoutMs = this.controlTimeoutMs,
  ): Promise<unknown> {
    if (!this.child || !this.alive || this.closing) {
      return Promise.reject(
        new AcpTransportError(`ACP client is not connected (${method})`, {
          exitCode: this.exitCode,
          signal: this.exitSignal,
          stderr: this.stderrTail,
        }),
      );
    }

    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequest = { method, resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(
            new AcpTransportError(
              `ACP request ${method} timed out after ${timeoutMs}ms`,
              {
                exitCode: this.exitCode,
                signal: this.exitSignal,
                stderr: this.stderrTail,
              },
            ),
          );
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      const written = this.writeMessage({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });
      if (!written) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(
          new AcpTransportError(`Failed to write ACP request ${method}`, {
            exitCode: this.exitCode,
            signal: this.exitSignal,
            stderr: this.stderrTail,
          }),
        );
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.child || !this.alive) return;
    this.writeMessage({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async close(graceMs = 1_000): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.performClose(graceMs);
    return this.closePromise;
  }

  async kill(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.performKill();
    return this.closePromise;
  }

  private async performClose(graceMs: number): Promise<void> {
    this.closing = true;
    this.rejectAllPending(
      new AcpTransportError("ACP client closed", {
        exitCode: this.exitCode,
        signal: this.exitSignal,
        stderr: this.stderrTail,
      }),
    );

    const child = this.child;
    if (!child) {
      this.cleanupOwnedLogFile();
      return;
    }

    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }

    if (this.alive && this.exitPromise) {
      const exitedGracefully = await this.waitForExit(graceMs);
      if (!exitedGracefully && this.alive) {
        await this.terminateProcessGroup(child);
      }
    }

    this.destroyStreams(child);
    this.cleanupOwnedLogFile();
  }

  private async performKill(): Promise<void> {
    this.closing = true;
    this.rejectAllPending(
      new AcpTransportError("ACP client killed", {
        exitCode: this.exitCode,
        signal: this.exitSignal,
        stderr: this.stderrTail,
      }),
    );

    const child = this.child;
    if (child) {
      try {
        child.stdin?.destroy();
      } catch {
        /* ignore */
      }
      if (this.alive) {
        await this.terminateProcessGroup(child);
      }
      this.destroyStreams(child);
    }

    this.cleanupOwnedLogFile();
  }

  private async terminateProcessGroup(child: ChildProcess): Promise<void> {
    killTree(child, "SIGTERM");
    const exitedAfterTerm = await this.waitForExit(1_000);
    if (!exitedAfterTerm && this.alive) {
      killTree(child, "SIGKILL");
      await this.waitForExit(500);
    } else {
      // Reap any lingering grandchildren in the detached process group.
      killTree(child, "SIGKILL");
    }
    if (this.alive) {
      this.alive = false;
      this.resolveExit?.();
    }
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (!this.alive || !this.exitPromise) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      void this.exitPromise!.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private destroyStreams(child: ChildProcess): void {
    try {
      child.stdin?.destroy();
    } catch {
      /* ignore */
    }
    try {
      child.stdout?.destroy();
    } catch {
      /* ignore */
    }
    try {
      child.stderr?.destroy();
    } catch {
      /* ignore */
    }
  }

  private cleanupOwnedLogFile(): void {
    if (!this.ownedLogFile) return;
    try {
      unlinkSync(this.ownedLogFile);
    } catch {
      /* best-effort cleanup */
    }
  }

  private geminiApiKey(): string | undefined {
    const key = this.effectiveEnv.GEMINI_API_KEY;
    if (typeof key !== "string") return undefined;
    const trimmed = key.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private async withAuthRecovery<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (
        !this.authAttempted &&
        isAuthRequiredError(error) &&
        this.geminiApiKey() !== undefined
      ) {
        this.authAttempted = true;
        await this.authenticate("gemini-api-key");
        return await fn();
      }
      throw error;
    }
  }

  private writeMessage(
    message: Parameters<typeof serializeJsonRpc>[0],
  ): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(serializeJsonRpc(message));
      return true;
    } catch {
      return false;
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private handleIncomingMessage(message: Record<string, unknown>): void {
    if (isJsonRpcResponse(message)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);

      const error = readJsonRpcError(message);
      if (error) {
        pending.reject(
          new AcpRpcError(
            error.code,
            error.message,
            pending.method,
            error.data,
          ),
        );
      } else {
        pending.resolve("result" in message ? message.result : undefined);
      }
      return;
    }

    if (isJsonRpcRequest(message)) {
      void this.handleAgentRequest(message.id, message.method, message.params);
      return;
    }

    if (isJsonRpcNotification(message)) {
      this.handleNotification(message.method, message.params);
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === "session/update") {
      const obj = asRecord(params);
      const sessionId =
        typeof obj?.sessionId === "string" ? obj.sessionId : undefined;
      const update = asRecord(obj?.update);
      if (sessionId && update) {
        const handler = this.sessionHandlers.get(sessionId);
        try {
          handler?.onUpdate?.(update);
        } catch {
          /* isolate handler errors */
        }
      }
    }

    try {
      this.options.onNotification?.(method, params);
    } catch {
      /* isolate listener errors */
    }
    for (const listener of this.notificationListeners) {
      try {
        listener(method, params);
      } catch {
        /* isolate listener errors */
      }
    }
  }

  private async handleAgentRequest(
    id: JsonRpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (method === "session/request_permission") {
      const reqParams: AcpRequestPermissionParams = asRecord(params) ?? {};
      const sessionId =
        typeof reqParams.sessionId === "string"
          ? reqParams.sessionId
          : undefined;
      const sessionHandler = sessionId
        ? this.sessionHandlers.get(sessionId)?.onPermissionRequest
        : undefined;
      const handler =
        sessionHandler ??
        this.options.onPermissionRequest ??
        defaultFailClosedPermission;

      let result: AcpRequestPermissionResult;
      try {
        result = await handler(reqParams);
      } catch {
        result = cancelPermissionOutcome();
      }
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        result,
      });
      return;
    }

    // Never leave unknown Agent→Client requests (e.g. `elicitation/create`,
    // subagent prompts) unanswered — reply immediately with `-32601`.
    this.writeMessage({
      jsonrpc: "2.0",
      id,
      error: {
        code: RPC_METHOD_NOT_FOUND,
        message: `Method not found: ${method}`,
      },
    });
  }
}
