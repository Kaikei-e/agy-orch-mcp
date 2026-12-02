import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { removeIsolatedEnv } from "../isolation.js";
import { AcpClient, AcpTransportError } from "./client.js";
import {
  type AcpAutonomy,
  type AcpEffort,
  type AcpMode,
  type AcpSessionResult,
} from "./protocol.js";

export interface AcpPoolOptions {
  maxConcurrent?: number;
  idleTimeoutMs?: number;
  sweepIntervalMs?: number;
  maxWarmSessionsPerWorker?: number;
  controlTimeoutMs?: number;
  closeGraceMs?: number;
  /** Optional NDJSON max line size override (defaults to max(maxBufferBytes, 32 MiB)). */
  maxLineBytes?: number;
  /** Optional base temp dir override for ACP log files (defaults to os.tmpdir()). */
  tempBaseDir?: string;
}

export interface TurnSlotOptions {
  lockKey?: string;
  queueTimeoutMs?: number;
  onQueued?: (position: number) => void;
  signal?: AbortSignal;
}

export interface TurnSlotContext {
  readonly queuedMs?: number;
  setLockKey: (lockKey: string) => void;
  registerActiveSession: (client: AcpClient, sessionId: string) => () => void;
}

export type TurnSlotOutcome<T> =
  | { ok: true; value: T; queuedMs?: number }
  | {
      ok: false;
      failure: "BUSY" | "CANCELED";
      error: string;
      queuedMs?: number;
    };

export interface AcquireSessionParams {
  bin: string;
  autonomy: AcpAutonomy;
  env?: Record<string, string>;
  envProfileKey?: string;
  workspace: string;
  conversationId?: string;
  additionalDirectories?: string[];
  processPerSession?: boolean;
  maxBufferBytes?: number;
  addDirs?: string[];
  workerEnvDir?: string;
}

export interface WarmSession {
  readonly sessionId: string;
  readonly workerKey: string;
  readonly client: AcpClient;
  readonly workspace: string;
  lastMode: AcpMode;
  lastModel?: string;
  lastEffort?: AcpEffort;
  lastUsedAt: number;
  inUse: boolean;
  lastKnownContextUsed?: number;
}

export interface AcquireSessionResult {
  session: WarmSession;
  reused: boolean;
  resumed: boolean;
  sessionResult?: AcpSessionResult;
}

export interface AcpPoolStats {
  activeTurns: number;
  queuedTurns: number;
  workerCount: number;
  warmSessionCount: number;
  closed: boolean;
}

interface ActiveTurnEntry {
  lockKey?: string;
  done: Promise<void>;
  activeSessions: Set<{ client: AcpClient; sessionId: string }>;
}

interface QueueEntry {
  options: TurnSlotOptions;
  enqueuedAt: number;
  lastPosition: number;
  start: (queuedMs: number) => void;
  cancel: () => void;
}

interface WorkerEntry {
  readonly key: string;
  readonly autonomy: AcpAutonomy;
  readonly client: AcpClient;
  readonly ready: Promise<AcpClient>;
  readonly workerEnvDir?: string;
  connecting: boolean;
  activeTurns: number;
  lastUsedAt: number;
}

function hashEnvProfile(env: Record<string, string> | undefined): string {
  if (!env) return "default";
  const entries = Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "default";
  const hash = createHash("sha256");
  for (const [k, v] of entries) {
    hash.update(`${k}=${v}\0`);
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * `cwd` is part of the key because agy acp adds its process cwd to every
 * session's workspace roots, loading that directory's hooks, rules, and skills.
 */
export function computeWorkerKey(params: {
  bin: string;
  autonomy: AcpAutonomy;
  cwd: string;
  env?: Record<string, string>;
  envProfileKey?: string;
  processPerSession?: boolean;
  addDirs?: string[];
}): string {
  const envKey = params.envProfileKey ?? hashEnvProfile(params.env);
  const dirsKey = params.addDirs?.length
    ? [...params.addDirs].sort().join("\0")
    : "";
  return JSON.stringify([
    params.bin,
    params.autonomy,
    path.resolve(params.cwd),
    Boolean(params.processPerSession),
    envKey,
    dirsKey,
  ]);
}

function normalizeMode(value: string | undefined): AcpMode {
  if (
    value === "plan" ||
    value === "accept-edits" ||
    value === "auto" ||
    value === "default"
  ) {
    return value;
  }
  return "default";
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    void promise.then(finish, finish);
  });
}

export class AcpPool {
  readonly id = randomUUID().slice(0, 8);
  private readonly maxConcurrent: number;
  private readonly idleTimeoutMs: number;
  private readonly maxWarmSessionsPerWorker: number;
  private readonly controlTimeoutMs: number;
  private readonly closeGraceMs: number;
  private readonly maxLineBytes?: number;
  private readonly tempBaseDir?: string;

  private readonly activeTurns = new Set<ActiveTurnEntry>();
  private readonly queue: QueueEntry[] = [];
  private readonly workers = new Map<string, WorkerEntry>();
  private readonly sessions = new Map<string, WarmSession>();
  private readonly tempDirs = new Set<string>();
  private readonly sweepTimer: NodeJS.Timeout;

  private closed = false;
  private closePromise?: Promise<void>;

  constructor(options: AcpPoolOptions = {}) {
    const maxConcurrent = options.maxConcurrent ?? 8;
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error("maxConcurrent must be a positive integer");
    }
    this.maxConcurrent = maxConcurrent;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 300_000;
    this.maxWarmSessionsPerWorker = options.maxWarmSessionsPerWorker ?? 32;
    this.controlTimeoutMs = options.controlTimeoutMs ?? 30_000;
    this.closeGraceMs = options.closeGraceMs ?? 1_000;
    this.maxLineBytes = options.maxLineBytes;
    this.tempBaseDir = options.tempBaseDir;

    const sweepIntervalMs =
      options.sweepIntervalMs ??
      Math.min(Math.max(Math.floor(this.idleTimeoutMs / 2), 25), 30_000);
    this.sweepTimer = setInterval(() => {
      void this.sweepIdle();
    }, sweepIntervalMs);
    this.sweepTimer.unref();
  }

  stats(): AcpPoolStats {
    return {
      activeTurns: this.activeTurns.size,
      queuedTurns: this.queue.length,
      workerCount: this.workers.size,
      warmSessionCount: this.sessions.size,
      closed: this.closed,
    };
  }

  registerTempDir(dirPath: string): void {
    this.tempDirs.add(dirPath);
  }

  runTurn<T>(
    options: TurnSlotOptions,
    fn: (context: TurnSlotContext) => Promise<T>,
  ): Promise<TurnSlotOutcome<T>> {
    if (this.closed || options.signal?.aborted) {
      return Promise.resolve({
        ok: false,
        failure: "CANCELED",
        error: "Request canceled before starting agy",
      });
    }

    if (options.lockKey !== undefined && this.isLockKeyInUse(options.lockKey)) {
      return Promise.resolve({
        ok: false,
        failure: "BUSY",
        error:
          "This conversation is already running. Wait for it to finish before continuing it.",
      });
    }

    if (this.activeTurns.size >= this.maxConcurrent) {
      const queueTimeoutMs = options.queueTimeoutMs;
      if (!queueTimeoutMs || queueTimeoutMs <= 0) {
        return Promise.resolve({
          ok: false,
          failure: "BUSY",
          error: `All ${this.maxConcurrent} agy slots are in use. Wait for a call to finish or raise AGY_MCP_MAX_CONCURRENT.`,
        });
      }
      return this.enqueueTurn(options, queueTimeoutMs, fn);
    }

    return this.executeTurn(options, fn);
  }

  async acquireSession(
    params: AcquireSessionParams,
  ): Promise<AcquireSessionResult> {
    if (this.closed) {
      throw new AcpTransportError("ACP pool is closed");
    }

    const resolvedWorkspace = path.resolve(params.workspace);
    const workerKey = computeWorkerKey({
      bin: params.bin,
      autonomy: params.autonomy,
      cwd: resolvedWorkspace,
      env: params.env,
      envProfileKey: params.envProfileKey,
      processPerSession: params.processPerSession,
      addDirs: params.addDirs,
    });

    if (params.conversationId) {
      const requestedKey = params.conversationId.toLowerCase();
      const existing = this.sessions.get(requestedKey);
      if (existing) {
        const existingWorker = this.workers.get(existing.workerKey);
        if (
          existing.client.isAlive() &&
          existing.workerKey === workerKey &&
          path.resolve(existing.workspace) === resolvedWorkspace &&
          !existing.inUse &&
          existingWorker?.client === existing.client
        ) {
          existing.inUse = true;
          existing.lastUsedAt = Date.now();
          existingWorker.activeTurns++;
          existingWorker.lastUsedAt = Date.now();
          return { session: existing, reused: true, resumed: false };
        }

        // Different worker profile, workspace, or dead client: evict old warm session first.
        this.sessions.delete(requestedKey);
        if (existing.client.isAlive()) {
          await raceWithTimeout(
            existing.client.sessionClose(existing.sessionId).catch(() => {}),
            Math.min(this.closeGraceMs, 1_000),
          );
        }
      }

      const worker = await this.getOrCreateWorker(workerKey, params);
      try {
        const sessionResult = await worker.client.sessionResume({
          sessionId: params.conversationId,
          cwd: resolvedWorkspace,
        });
        const sessionId = sessionResult.sessionId || params.conversationId;
        const session: WarmSession = {
          sessionId,
          workerKey,
          client: worker.client,
          workspace: resolvedWorkspace,
          lastMode: normalizeMode(sessionResult.modes?.currentModeId),
          lastModel: sessionResult.models?.currentModelId,
          lastUsedAt: Date.now(),
          inUse: true,
        };
        this.sessions.set(sessionId.toLowerCase(), session);
        await this.evictExcessWarmSessions(workerKey);
        return { session, reused: false, resumed: true, sessionResult };
      } catch (error) {
        worker.activeTurns = Math.max(0, worker.activeTurns - 1);
        worker.lastUsedAt = Date.now();
        throw error;
      }
    }

    const worker = await this.getOrCreateWorker(workerKey, params);
    try {
      const sessionResult = await worker.client.sessionNew({
        cwd: resolvedWorkspace,
        ...(params.additionalDirectories?.length
          ? { additionalDirectories: params.additionalDirectories }
          : {}),
      });
      const sessionId = sessionResult.sessionId;
      if (!sessionId) {
        throw new AcpTransportError(
          "agy acp session/new did not return a sessionId",
        );
      }
      const session: WarmSession = {
        sessionId,
        workerKey,
        client: worker.client,
        workspace: resolvedWorkspace,
        lastMode: normalizeMode(sessionResult.modes?.currentModeId),
        lastModel: sessionResult.models?.currentModelId,
        lastUsedAt: Date.now(),
        inUse: true,
      };
      this.sessions.set(sessionId.toLowerCase(), session);
      await this.evictExcessWarmSessions(workerKey);
      return { session, reused: false, resumed: false, sessionResult };
    } catch (error) {
      worker.activeTurns = Math.max(0, worker.activeTurns - 1);
      worker.lastUsedAt = Date.now();
      throw error;
    }
  }

  releaseSession(
    session: WarmSession,
    options: { evict?: boolean } = {},
  ): void {
    session.inUse = false;
    session.lastUsedAt = Date.now();

    const worker = this.workers.get(session.workerKey);
    if (worker && worker.client === session.client) {
      worker.activeTurns = Math.max(0, worker.activeTurns - 1);
      worker.lastUsedAt = Date.now();
    }

    const sessionKey = session.sessionId.toLowerCase();
    if (options.evict || this.closed || !session.client.isAlive()) {
      if (this.sessions.get(sessionKey) === session) {
        this.sessions.delete(sessionKey);
      }
      if (session.client.isAlive()) {
        void session.client.sessionClose(session.sessionId).catch(() => {});
      }
    }
  }

  async evictAndKillWorker(client: AcpClient): Promise<void> {
    this.removeWorkerReferences(client);
    await client.kill();
  }

  async sweepIdle(): Promise<void> {
    if (this.closed) return;
    const now = Date.now();

    const expiredSessions: WarmSession[] = [];
    for (const session of this.sessions.values()) {
      if (!session.inUse && now - session.lastUsedAt >= this.idleTimeoutMs) {
        expiredSessions.push(session);
      }
    }

    for (const session of expiredSessions) {
      const sessionKey = session.sessionId.toLowerCase();
      if (this.sessions.get(sessionKey) === session && !session.inUse) {
        this.sessions.delete(sessionKey);
        if (session.client.isAlive()) {
          await raceWithTimeout(
            session.client.sessionClose(session.sessionId).catch(() => {}),
            Math.min(this.closeGraceMs, 1_000),
          );
        }
      }
    }

    const idleWorkers: WorkerEntry[] = [];
    for (const worker of this.workers.values()) {
      if (worker.connecting || worker.activeTurns > 0) continue;
      if (this.countSessionsForWorker(worker.key) > 0) continue;
      if (now - worker.lastUsedAt >= this.idleTimeoutMs) {
        idleWorkers.push(worker);
      }
    }

    for (const worker of idleWorkers) {
      if (
        this.workers.get(worker.key) === worker &&
        !worker.connecting &&
        worker.activeTurns === 0 &&
        this.countSessionsForWorker(worker.key) === 0
      ) {
        await this.shutdownWorker(worker);
      }
    }
  }

  private async retireIdleWorkers(limit: number): Promise<void> {
    const idle = [...this.workers.values()]
      .filter(
        (worker) =>
          !worker.connecting &&
          worker.activeTurns === 0 &&
          ![...this.sessions.values()].some(
            (session) => session.workerKey === worker.key && session.inUse,
          ),
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const worker of idle) {
      if (this.workers.size <= limit) return;
      if (this.workers.get(worker.key) !== worker) continue;
      await this.shutdownWorker(worker);
    }
  }

  private async shutdownWorker(worker: WorkerEntry): Promise<void> {
    this.removeWorkerReferences(worker.client);
    await worker.client.close(this.closeGraceMs).catch(() => {});
    if (worker.workerEnvDir) {
      this.tempDirs.delete(worker.workerEnvDir);
      await removeIsolatedEnv(worker.workerEnvDir).catch(() => {});
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    this.closed = true;
    clearInterval(this.sweepTimer);

    // Cancel all queued turn waiters immediately.
    const queued = this.queue.splice(0, this.queue.length);
    for (const waiter of queued) {
      waiter.cancel();
    }

    // Cancel any active turns & collect active session pairs.
    const activeTurnEntries = [...this.activeTurns];
    const sessionsToClose: Array<{ client: AcpClient; sessionId: string }> = [];
    const seenSessionIds = new Set<string>();

    for (const turn of activeTurnEntries) {
      for (const active of turn.activeSessions) {
        if (active.client.isAlive()) {
          active.client.sessionCancel(active.sessionId);
          if (!seenSessionIds.has(active.sessionId)) {
            seenSessionIds.add(active.sessionId);
            sessionsToClose.push(active);
          }
        }
      }
    }

    for (const session of this.sessions.values()) {
      if (session.client.isAlive() && !seenSessionIds.has(session.sessionId)) {
        seenSessionIds.add(session.sessionId);
        sessionsToClose.push({
          client: session.client,
          sessionId: session.sessionId,
        });
      }
    }
    this.sessions.clear();

    // Best-effort `session/close` for every active & warm session, bounded by closeGraceMs.
    if (sessionsToClose.length > 0) {
      await raceWithTimeout(
        Promise.allSettled(
          sessionsToClose.map(({ client, sessionId }) =>
            client.sessionClose(sessionId),
          ),
        ),
        this.closeGraceMs,
      );
    }

    // Close all pooled ACP worker processes (EOF -> grace -> SIGTERM -> SIGKILL).
    const workers = [...this.workers.values()];
    this.workers.clear();
    await Promise.allSettled(
      workers.map(async (entry) => {
        await entry.ready.catch(() => {});
        await entry.client.close(this.closeGraceMs);
      }),
    );

    // Wait for active turns to finish unwinding.
    await Promise.allSettled(activeTurnEntries.map((turn) => turn.done));

    // Remove temporary ACP env/log directories created by this pool.
    const dirs = [...this.tempDirs];
    this.tempDirs.clear();
    await Promise.allSettled(
      dirs.map(async (dir) => {
        try {
          await removeIsolatedEnv(dir);
        } catch {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      }),
    );
  }

  private isLockKeyInUse(lockKey: string): boolean {
    for (const turn of this.activeTurns) {
      if (turn.lockKey === lockKey) return true;
    }
    return this.queue.some((waiter) => waiter.options.lockKey === lockKey);
  }

  private notifyQueuePositions(): void {
    for (let i = 0; i < this.queue.length; i++) {
      const entry = this.queue[i]!;
      const pos = i + 1;
      if (entry.lastPosition !== pos) {
        entry.lastPosition = pos;
        entry.options.onQueued?.(pos);
      }
    }
  }

  private drainQueue(): void {
    while (
      !this.closed &&
      this.activeTurns.size < this.maxConcurrent &&
      this.queue.length > 0
    ) {
      const next = this.queue.shift()!;
      this.notifyQueuePositions();
      next.start(Date.now() - next.enqueuedAt);
    }
  }

  private enqueueTurn<T>(
    options: TurnSlotOptions,
    queueTimeoutMs: number,
    fn: (context: TurnSlotContext) => Promise<T>,
  ): Promise<TurnSlotOutcome<T>> {
    const enqueuedAt = Date.now();
    return new Promise<TurnSlotOutcome<T>>((resolve) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };

      const removeFromQueue = () => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
          this.notifyQueuePositions();
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        removeFromQueue();
        resolve({
          ok: false,
          failure: "CANCELED",
          error: "Request canceled",
          queuedMs: Date.now() - enqueuedAt,
        });
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        removeFromQueue();
        resolve({
          ok: false,
          failure: "BUSY",
          error: `Waited ${queueTimeoutMs / 1_000} seconds for a free agy slot; all ${this.maxConcurrent} slots stayed busy.`,
          queuedMs: Date.now() - enqueuedAt,
        });
      }, queueTimeoutMs);
      timer.unref?.();

      const entry: QueueEntry = {
        options,
        enqueuedAt,
        lastPosition: this.queue.length + 1,
        start: (queuedMs: number) => {
          if (settled) return;
          settled = true;
          cleanup();
          void this.executeTurn(options, fn, queuedMs).then(resolve);
        },
        cancel: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            ok: false,
            failure: "CANCELED",
            error: "Request canceled",
            queuedMs: Date.now() - enqueuedAt,
          });
        },
      };

      this.queue.push(entry);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      options.onQueued?.(entry.lastPosition);
    });
  }

  private executeTurn<T>(
    options: TurnSlotOptions,
    fn: (context: TurnSlotContext) => Promise<T>,
    queuedMs?: number,
  ): Promise<TurnSlotOutcome<T>> {
    if (this.closed || options.signal?.aborted) {
      return Promise.resolve({
        ok: false,
        failure: "CANCELED",
        error: "Request canceled",
        ...(queuedMs !== undefined ? { queuedMs } : {}),
      });
    }

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const active: ActiveTurnEntry = {
      lockKey: options.lockKey,
      done,
      activeSessions: new Set(),
    };
    this.activeTurns.add(active);

    const context: TurnSlotContext = {
      ...(queuedMs !== undefined ? { queuedMs } : {}),
      setLockKey: (lockKey: string) => {
        active.lockKey = lockKey;
      },
      registerActiveSession: (client: AcpClient, sessionId: string) => {
        const pair = { client, sessionId };
        active.activeSessions.add(pair);
        return () => {
          active.activeSessions.delete(pair);
        };
      },
    };

    return (async (): Promise<TurnSlotOutcome<T>> => {
      try {
        const value = await fn(context);
        return {
          ok: true,
          value,
          ...(queuedMs !== undefined ? { queuedMs } : {}),
        };
      } finally {
        this.activeTurns.delete(active);
        resolveDone();
        this.drainQueue();
      }
    })();
  }

  private async getOrCreateWorker(
    workerKey: string,
    params: AcquireSessionParams,
  ): Promise<WorkerEntry> {
    const existing = this.workers.get(workerKey);
    if (existing) {
      try {
        const client = await existing.ready;
        if (client.isAlive() && this.workers.get(workerKey) === existing) {
          existing.activeTurns++;
          existing.lastUsedAt = Date.now();
          return existing;
        }
      } catch {
        // Failed startup already removed below; fall through to spawn fresh worker.
      }
      if (this.workers.get(workerKey) === existing) {
        this.removeWorkerReferences(existing.client);
      }
    }

    if (this.closed) {
      throw new AcpTransportError("ACP pool is closed");
    }

    const client = new AcpClient({
      bin: params.bin,
      cwd: path.resolve(params.workspace),
      autonomy: params.autonomy,
      processPerSession: params.processPerSession,
      addDirs: params.addDirs,
      env: params.env,
      controlTimeoutMs: this.controlTimeoutMs,
      maxLineBytes:
        this.maxLineBytes ??
        Math.max(params.maxBufferBytes ?? 0, 32 * 1024 * 1024),
      tempBaseDir: this.tempBaseDir,
      onUnexpectedExit: () => {
        this.removeWorkerReferences(client);
      },
    });

    const entry: WorkerEntry = {
      key: workerKey,
      autonomy: params.autonomy,
      client,
      ready: undefined as unknown as Promise<AcpClient>,
      workerEnvDir: params.workerEnvDir,
      connecting: true,
      activeTurns: 1,
      lastUsedAt: Date.now(),
    };
    const ready = client
      .connect()
      .then(
        () => client,
        (error) => {
          if (this.workers.get(workerKey)?.client === client) {
            this.removeWorkerReferences(client);
          }
          throw error;
        },
      )
      .finally(() => {
        entry.connecting = false;
      });
    (entry as { ready: Promise<AcpClient> }).ready = ready;
    this.workers.set(workerKey, entry);
    // Workers are per workspace, so one-shot workspaces such as batch
    // worktrees would otherwise each hold an idle agy process until the sweep.
    // Retire only after registering this worker so concurrent callers share it.
    ready.catch(() => {});
    await this.retireIdleWorkers(this.maxConcurrent);

    await ready;
    if (this.closed) {
      this.removeWorkerReferences(client);
      await client.close(this.closeGraceMs);
      throw new AcpTransportError("ACP pool closed during worker startup");
    }
    entry.lastUsedAt = Date.now();
    return entry;
  }

  private removeWorkerReferences(client: AcpClient): void {
    for (const [key, worker] of this.workers.entries()) {
      if (worker.client === client) {
        this.workers.delete(key);
      }
    }
    for (const [sessionId, session] of this.sessions.entries()) {
      if (session.client === client) {
        this.sessions.delete(sessionId);
      }
    }
  }

  private countSessionsForWorker(workerKey: string): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.workerKey === workerKey) count++;
    }
    return count;
  }

  private async evictExcessWarmSessions(workerKey: string): Promise<void> {
    const candidates: WarmSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.workerKey === workerKey && !session.inUse) {
        candidates.push(session);
      }
    }
    const totalForWorker = this.countSessionsForWorker(workerKey);
    const excess = totalForWorker - this.maxWarmSessionsPerWorker;
    if (excess <= 0 || candidates.length === 0) return;

    candidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const toEvict = candidates.slice(0, excess);
    for (const session of toEvict) {
      const sessionKey = session.sessionId.toLowerCase();
      if (this.sessions.get(sessionKey) === session && !session.inUse) {
        this.sessions.delete(sessionKey);
        if (session.client.isAlive()) {
          await raceWithTimeout(
            session.client.sessionClose(session.sessionId).catch(() => {}),
            Math.min(this.closeGraceMs, 1_000),
          );
        }
      }
    }
  }
}
