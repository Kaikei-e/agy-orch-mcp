import type { CommandRecord } from "../run-result.js";
import {
  asRecord,
  type AcpRequestPermissionParams,
  type AcpSessionPromptResult,
} from "./protocol.js";

const MAX_RECORDS = 200;
const MAX_TAIL_LINES = 20;
const MAX_TAIL_CHARS = 1_200;
const MAX_ERROR_CHARS = 500;
const MAX_COMMAND_CHARS = 500;

const EXIT_CODE = /Command exited with code (-?\d+)\./;
const BACKGROUND_TASK =
  /Tool is running as a background task with task id:\s*([^\n]+)/;
const FULL_OUTPUT_PATH =
  /full output in a file at file:\/\/([^\s]+?)\.?(?=\s|$)/;
const DENIED_ERROR =
  /permission check failed|Permission denied for|denied by pre-tool hook|user denied permission|permission denied/i;
const EXECUTOR_ERROR_LINE = /^\s*⚠\s*agent executor error:\s*(.+)$/i;

export interface AcpDeniedAction {
  action: string;
  toolCallId?: string;
  kind?: string;
  name?: string;
  title?: string;
  command?: string;
  resolution: "rejected" | "cancelled";
  reason?: PermissionDenialReason;
}

/** Why the bridge refused a `session/request_permission`, so guidance can name the fix. */
export type PermissionDenialReason =
  | "plan-mode"
  | "not-allow-listed"
  | "shell-construct"
  | "remote-mutation"
  | "sandbox-autonomy"
  | "not-a-command";

export interface AcpLedgerOptions {
  /** Context token count known before this turn started, for computing turn delta. */
  baselineUsedTokens?: number;
}

export type AcpUpdateKind =
  "message" | "thought" | "tool" | "usage" | "mode" | "config" | "other";

interface ToolCallState {
  toolCallId: string;
  stepIndex: number;
  startedAtMs: number;
  finishedAtMs?: number;
  title?: string;
  kind?: string;
  name?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
  locations?: unknown[];
  durationSeconds?: number;
  denied?: boolean;
  deniedReason?: string;
}

function decodeCommandLine(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string" && parsed.trim()) {
        return parsed.trim();
      }
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      const text = extractTextFromContent(item);
      if (text) parts.push(text);
    }
    return parts.join("\n");
  }
  const obj = asRecord(content);
  if (!obj) return "";
  if (obj.type === "text" && typeof obj.text === "string") {
    return obj.text;
  }
  if (obj.type === "content" && obj.content !== undefined) {
    return extractTextFromContent(obj.content);
  }
  if (typeof obj.text === "string") {
    return obj.text;
  }
  return "";
}

function extractCommandFromTool(
  rawInput: unknown,
  title: string | undefined,
  isExecute: boolean,
): string | undefined {
  if (typeof rawInput === "string") {
    const decoded = decodeCommandLine(rawInput);
    if (decoded) return decoded.slice(0, MAX_COMMAND_CHARS);
  }
  const inputObj = asRecord(rawInput);
  if (inputObj) {
    for (const key of ["CommandLine", "commandLine", "command", "cmd"]) {
      const candidate = decodeCommandLine(inputObj[key]);
      if (candidate) return candidate.slice(0, MAX_COMMAND_CHARS);
    }
  }
  if (isExecute && typeof title === "string") {
    const trimmed = title.trim();
    if (trimmed) {
      return trimmed.slice(0, MAX_COMMAND_CHARS);
    }
  }
  return undefined;
}

function truncateTail(text: string): string | undefined {
  const cleaned = text.replace(/\r/g, "").replace(/\n+$/, "");
  if (!cleaned) return undefined;
  const lines = cleaned.split("\n").slice(-MAX_TAIL_LINES).join("\n");
  return lines.length > MAX_TAIL_CHARS ? lines.slice(-MAX_TAIL_CHARS) : lines;
}

function extractOutputTail(output: string): string | undefined {
  const marker = "Command output:\n";
  const index = output.indexOf(marker);
  if (index >= 0) {
    return truncateTail(output.slice(index + marker.length));
  }
  return truncateTail(output);
}

function extractErrorString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  const obj = asRecord(value);
  if (obj && typeof obj.message === "string" && obj.message.trim()) {
    return obj.message.trim();
  }
  return undefined;
}

function extractNumericField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function isExecuteTool(state: ToolCallState): boolean {
  if (state.kind === "execute") return true;
  if (state.name === "run_command" || state.name === "RunCommand") return true;
  const inputObj = asRecord(state.rawInput);
  if (
    inputObj &&
    (typeof inputObj.CommandLine === "string" ||
      typeof inputObj.commandLine === "string")
  ) {
    return true;
  }
  return false;
}

function applyOptionalField<K extends keyof ToolCallState>(
  target: ToolCallState,
  key: K,
  update: Record<string, unknown>,
  sourceKey: string,
): void {
  if (!(sourceKey in update)) return;
  const value = update[sourceKey];
  if (value === undefined) return;
  if (value === null) {
    delete target[key];
    return;
  }
  (target as unknown as Record<string, unknown>)[key as string] = value;
}

/**
 * Per-turn ACP update ledger that accumulates response text, detects
 * `agy acp` v1.5.21 executor errors, tracks `tool_call`/`tool_call_update`
 * execution records (`CommandRecord`), usage updates, and permission denials.
 */
export class AcpLedger {
  private readonly responseChunks: string[] = [];
  private readonly tools = new Map<string, ToolCallState>();
  private readonly deniedActionEntries: AcpDeniedAction[] = [];
  private readonly explicitDeniedCommands = new Set<string>();
  private nextStepIndex = 1;
  private detectedExecutorError?: string;
  private latestUsageUpdate?: {
    used: number;
    size: number;
    cost?: Record<string, unknown>;
  };
  private promptUsage?: Record<string, unknown>;
  private readonly baselineUsedTokens?: number;
  private currentMode?: string;

  constructor(options: AcpLedgerOptions = {}) {
    this.baselineUsedTokens = options.baselineUsedTokens;
  }

  pushUpdate(update: Record<string, unknown>): AcpUpdateKind {
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      const text = extractTextFromContent(update.content);
      if (text) {
        this.responseChunks.push(text);
        this.checkChunkForExecutorError(text);
      }
      return "message";
    }

    if (kind === "agent_thought_chunk") {
      return "thought";
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      this.upsertToolCall(update);
      return "tool";
    }

    if (kind === "usage_update") {
      this.handleUsageUpdate(update);
      return "usage";
    }

    if (kind === "current_mode_update") {
      if (
        typeof update.currentModeId === "string" &&
        update.currentModeId.length > 0
      ) {
        this.currentMode = update.currentModeId;
      }
      return "mode";
    }

    if (kind === "config_option_update") {
      return "config";
    }

    return "other";
  }

  pushPromptResult(result: AcpSessionPromptResult): void {
    const usage = asRecord(result.usage);
    if (usage) {
      this.promptUsage = { ...usage };
    }
  }

  recordPermissionDenial(
    params: AcpRequestPermissionParams,
    resolution: "rejected" | "cancelled",
    reason?: PermissionDenialReason,
  ): void {
    const toolCall = asRecord(params.toolCall);
    const toolCallId =
      typeof toolCall?.toolCallId === "string"
        ? toolCall.toolCallId
        : undefined;
    const kind = typeof toolCall?.kind === "string" ? toolCall.kind : undefined;
    const name = typeof toolCall?.name === "string" ? toolCall.name : undefined;
    const title =
      typeof toolCall?.title === "string"
        ? toolCall.title
        : typeof params.title === "string"
          ? params.title
          : undefined;
    const rawInput = toolCall?.rawInput;
    const isExec =
      kind === "execute" || name === "run_command" || name === "RunCommand";
    const command = extractCommandFromTool(rawInput, title, isExec);

    if (command) {
      this.explicitDeniedCommands.add(command);
    }

    this.deniedActionEntries.push({
      action: isExec ? "command" : (kind ?? name ?? "tool"),
      ...(toolCallId ? { toolCallId } : {}),
      ...(kind ? { kind } : {}),
      ...(name ? { name } : {}),
      ...(title ? { title } : {}),
      ...(command ? { command } : {}),
      resolution,
      ...(reason ? { reason } : {}),
    });

    if (toolCallId) {
      const existing = this.tools.get(toolCallId);
      if (existing) {
        existing.denied = true;
        existing.deniedReason =
          resolution === "rejected"
            ? "Permission denied by headless ACP policy"
            : "Permission request cancelled by headless ACP policy";
        existing.finishedAtMs ??= Date.now();
      } else {
        const state: ToolCallState = {
          toolCallId,
          stepIndex: this.nextStepIndex++,
          startedAtMs: Date.now(),
          finishedAtMs: Date.now(),
          ...(title ? { title } : {}),
          ...(kind ? { kind } : {}),
          ...(name ? { name } : {}),
          ...(rawInput !== undefined ? { rawInput } : {}),
          status: "failed",
          denied: true,
          deniedReason:
            resolution === "rejected"
              ? "Permission denied by headless ACP policy"
              : "Permission request cancelled by headless ACP policy",
        };
        this.setToolState(toolCallId, state);
      }
    }
  }

  responseText(): string {
    return this.responseChunks.join("");
  }

  /**
   * Detects `agy acp` v1.5.21's silent error-as-`end_turn` quirk where the
   * agent emits an `agent_message_chunk` containing `⚠ agent executor error: ...`
   * and resolves `session/prompt` with `stopReason: "end_turn"`.
   */
  executorError(): string | undefined {
    if (this.detectedExecutorError) {
      return this.detectedExecutorError;
    }
    const full = this.responseText().trim();
    if (!full) return undefined;
    const lines = full
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const firstLine = lines[0];
    if (firstLine && EXECUTOR_ERROR_LINE.test(firstLine)) {
      return firstLine;
    }
    const lastLine = lines[lines.length - 1];
    if (lastLine && EXECUTOR_ERROR_LINE.test(lastLine)) {
      return lastLine;
    }
    return undefined;
  }

  commands(): CommandRecord[] {
    const results: CommandRecord[] = [];
    const sorted = [...this.tools.values()].sort(
      (a, b) => a.stepIndex - b.stepIndex,
    );
    for (const state of sorted) {
      if (!isExecuteTool(state)) continue;
      const command = extractCommandFromTool(state.rawInput, state.title, true);
      if (!command) continue;
      results.push(this.toCommandRecord(state, command));
    }
    return results;
  }

  deniedActions(): AcpDeniedAction[] {
    return this.deniedActionEntries.map((entry) => ({ ...entry }));
  }

  deniedCommands(): string[] {
    const seen = new Set<string>(this.explicitDeniedCommands);
    for (const rec of this.commands()) {
      if (rec.status === "denied" && rec.command) {
        seen.add(rec.command);
      }
    }
    return [...seen];
  }

  hasDenials(): boolean {
    if (this.deniedActionEntries.length > 0) return true;
    return this.deniedCommands().length > 0;
  }

  turnTokens(): number | undefined {
    if (this.promptUsage) {
      const total = extractNumericField(this.promptUsage, [
        "total_tokens",
        "totalTokens",
      ]);
      if (total !== undefined) return total;
      const input = extractNumericField(this.promptUsage, [
        "input_tokens",
        "inputTokens",
      ]);
      const output = extractNumericField(this.promptUsage, [
        "output_tokens",
        "outputTokens",
      ]);
      if (input !== undefined || output !== undefined) {
        return (input ?? 0) + (output ?? 0);
      }
    }
    if (this.latestUsageUpdate) {
      const used = this.latestUsageUpdate.used;
      if (
        this.baselineUsedTokens !== undefined &&
        used >= this.baselineUsedTokens
      ) {
        const delta = used - this.baselineUsedTokens;
        return delta > 0 ? delta : used;
      }
      return used;
    }
    return undefined;
  }

  latestContextUsed(): number | undefined {
    return this.latestUsageUpdate?.used;
  }

  usage(): Record<string, unknown> | undefined {
    if (!this.promptUsage && !this.latestUsageUpdate) return undefined;
    const merged: Record<string, unknown> = {
      ...(this.latestUsageUpdate
        ? {
            used: this.latestUsageUpdate.used,
            size: this.latestUsageUpdate.size,
            ...(this.latestUsageUpdate.cost
              ? { cost: this.latestUsageUpdate.cost }
              : {}),
          }
        : {}),
      ...(this.promptUsage ?? {}),
    };
    const tokens = this.turnTokens();
    if (
      tokens !== undefined &&
      merged.total_tokens === undefined &&
      merged.totalTokens === undefined
    ) {
      merged.total_tokens = tokens;
    }
    return merged;
  }

  latestModeId(): string | undefined {
    return this.currentMode;
  }

  private checkChunkForExecutorError(chunk: string): void {
    const trimmed = chunk.trim();
    if (!trimmed) return;
    if (EXECUTOR_ERROR_LINE.test(trimmed)) {
      this.detectedExecutorError = trimmed;
      return;
    }
    // Handle multi-line chunks where a standalone error line was appended.
    for (const line of trimmed.split(/\r?\n/)) {
      if (EXECUTOR_ERROR_LINE.test(line.trim())) {
        this.detectedExecutorError = line.trim();
        return;
      }
    }
  }

  private handleUsageUpdate(update: Record<string, unknown>): void {
    const used = extractNumericField(update, ["used"]);
    const size = extractNumericField(update, ["size"]);
    if (used === undefined && size === undefined) return;
    const cost = asRecord(update.cost);
    this.latestUsageUpdate = {
      used: used ?? this.latestUsageUpdate?.used ?? 0,
      size: size ?? this.latestUsageUpdate?.size ?? 0,
      ...(cost ? { cost: { ...cost } } : {}),
    };
  }

  private upsertToolCall(update: Record<string, unknown>): void {
    const toolCallId =
      typeof update.toolCallId === "string" && update.toolCallId.length > 0
        ? update.toolCallId
        : undefined;
    if (!toolCallId) return;

    let state = this.tools.get(toolCallId);
    if (!state) {
      state = {
        toolCallId,
        stepIndex: this.nextStepIndex++,
        startedAtMs: Date.now(),
      };
      this.setToolState(toolCallId, state);
    }

    // ACP upsert semantics: omitted fields persist; `null` resets; arrays replace wholesale.
    applyOptionalField(state, "title", update, "title");
    applyOptionalField(state, "kind", update, "kind");
    applyOptionalField(state, "name", update, "name");
    applyOptionalField(state, "status", update, "status");
    applyOptionalField(state, "rawInput", update, "rawInput");
    applyOptionalField(state, "rawOutput", update, "rawOutput");

    if ("content" in update && update.content !== undefined) {
      if (update.content === null) {
        delete state.content;
      } else if (Array.isArray(update.content)) {
        state.content = [...update.content];
      }
    }

    if ("locations" in update && update.locations !== undefined) {
      if (update.locations === null) {
        delete state.locations;
      } else if (Array.isArray(update.locations)) {
        state.locations = [...update.locations];
      }
    }

    if (
      typeof update.duration_seconds === "number" &&
      Number.isFinite(update.duration_seconds)
    ) {
      state.durationSeconds = update.duration_seconds;
    }

    if (
      state.status === "completed" ||
      state.status === "failed" ||
      state.status === "cancelled"
    ) {
      state.finishedAtMs ??= Date.now();
    }
  }

  private setToolState(toolCallId: string, state: ToolCallState): void {
    this.tools.set(toolCallId, state);
    while (this.tools.size > MAX_RECORDS) {
      let oldestId: string | undefined;
      let oldestStep: number | undefined;
      for (const [id, entry] of this.tools.entries()) {
        if (oldestStep === undefined || entry.stepIndex < oldestStep) {
          oldestStep = entry.stepIndex;
          oldestId = id;
        }
      }
      if (oldestId === undefined) break;
      this.tools.delete(oldestId);
    }
  }

  private toCommandRecord(
    state: ToolCallState,
    command: string,
  ): CommandRecord {
    const duration =
      state.durationSeconds !== undefined
        ? state.durationSeconds
        : state.finishedAtMs !== undefined
          ? Math.round((state.finishedAtMs - state.startedAtMs) / 100) / 10
          : undefined;

    const outputObj = asRecord(state.rawOutput);
    const contentText = state.content
      ? extractTextFromContent(state.content)
      : "";

    let combinedOutput = "";
    if (typeof state.rawOutput === "string") {
      combinedOutput = state.rawOutput;
    } else if (outputObj) {
      const parts: string[] = [];
      if (typeof outputObj.output === "string" && outputObj.output) {
        parts.push(outputObj.output);
      } else {
        if (typeof outputObj.stdout === "string" && outputObj.stdout) {
          parts.push(outputObj.stdout);
        }
        if (typeof outputObj.stderr === "string" && outputObj.stderr) {
          parts.push(outputObj.stderr);
        }
      }
      combinedOutput = parts.join("\n");
    }
    if (!combinedOutput && contentText) {
      combinedOutput = contentText;
    }

    const normalizedOutput = combinedOutput.replace(/\r/g, "");
    const rawError =
      (outputObj ? extractErrorString(outputObj.error) : undefined) ??
      state.deniedReason;

    if (
      state.denied ||
      (rawError !== undefined && DENIED_ERROR.test(rawError)) ||
      (state.status === "failed" &&
        normalizedOutput.length > 0 &&
        DENIED_ERROR.test(normalizedOutput))
    ) {
      const errorMsg = (
        rawError ??
        (normalizedOutput || "Permission denied")
      ).slice(0, MAX_ERROR_CHARS);
      return {
        step_index: state.stepIndex,
        command,
        status: "denied",
        exit_code: null,
        error: errorMsg,
        ...(duration !== undefined ? { duration_seconds: duration } : {}),
      };
    }

    const bgMatch = BACKGROUND_TASK.exec(normalizedOutput);
    const bgId =
      (typeof outputObj?.background_task_id === "string"
        ? outputObj.background_task_id
        : undefined) ?? bgMatch?.[1]?.trim();
    if (bgId) {
      return {
        step_index: state.stepIndex,
        command,
        status: "background",
        exit_code: null,
        background_task_id: bgId,
        ...(duration !== undefined ? { duration_seconds: duration } : {}),
      };
    }

    if (
      state.status === undefined ||
      state.status === "pending" ||
      state.status === "in_progress"
    ) {
      return {
        step_index: state.stepIndex,
        command,
        status: "running",
        exit_code: null,
        ...(duration !== undefined ? { duration_seconds: duration } : {}),
      };
    }

    let exitCode: number | null = null;
    if (outputObj) {
      const numericCode = extractNumericField(outputObj, [
        "exitCode",
        "exit_code",
        "code",
      ]);
      if (numericCode !== undefined) {
        exitCode = numericCode;
      }
    }
    if (exitCode === null && normalizedOutput) {
      const codeMatch = EXIT_CODE.exec(normalizedOutput);
      if (codeMatch?.[1] !== undefined) {
        exitCode = Number.parseInt(codeMatch[1], 10);
      }
    }

    const outputTail = normalizedOutput
      ? extractOutputTail(normalizedOutput)
      : undefined;
    const fullOutputPath =
      (typeof outputObj?.full_output_path === "string"
        ? outputObj.full_output_path
        : undefined) ?? FULL_OUTPUT_PATH.exec(normalizedOutput)?.[1];

    let status: CommandRecord["status"];
    let errorText: string | undefined = rawError?.slice(0, MAX_ERROR_CHARS);

    if (state.status === "cancelled") {
      status = "failed";
      errorText ??= "cancelled";
    } else if (state.status === "failed") {
      status = "failed";
      if (!errorText && !outputTail) {
        errorText = "command failed";
      }
    } else {
      // completed
      status = exitCode !== null && exitCode !== 0 ? "failed" : "completed";
    }

    return {
      step_index: state.stepIndex,
      command,
      status,
      exit_code: exitCode,
      ...(outputTail !== undefined ? { output_tail: outputTail } : {}),
      ...(errorText !== undefined ? { error: errorText } : {}),
      ...(fullOutputPath !== undefined
        ? { full_output_path: fullOutputPath }
        : {}),
      ...(duration !== undefined ? { duration_seconds: duration } : {}),
    };
  }
}
