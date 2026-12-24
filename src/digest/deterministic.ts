import type { ArtifactStore } from "../artifacts/store.js";
import type {
  BatchResponseV1,
  GateResultV1,
  TaskResultV1,
} from "../domain/ir.js";
import { BridgeError } from "../errors.js";
import { estimateTokenCount } from "./token-budget.js";

export interface BuildDigestParams {
  runId: string;
  status: BatchResponseV1["status"];
  summary: string;
  tasks: TaskResultV1[];
  gates?: GateResultV1[];
  unresolved?: BatchResponseV1["unresolved"];
  budget_adjustments?: BatchResponseV1["budget_adjustments"];
  metrics: BatchResponseV1["metrics"];
  maxTokens?: number;
}

/** The digest is saved, but no response within `max_tokens` can carry it. */
export class CapacityExceededError extends BridgeError {
  readonly run_id: string;
  readonly recovery_pointer: BatchResponseV1["recovery_pointer"];
  readonly estimated_tokens: number;
  readonly max_tokens: number;

  constructor(details: {
    runId: string;
    recoveryPointer: BatchResponseV1["recovery_pointer"];
    estimatedTokens: number;
    maxTokens: number;
  }) {
    super(
      "CAPACITY_EXCEEDED",
      `CAPACITY_EXCEEDED: Minimal digest skeleton (${details.estimatedTokens} tokens) exceeds budget limit (${details.maxTokens} tokens) for run ${details.runId}`,
    );
    this.name = "CapacityExceededError";
    this.run_id = details.runId;
    this.recovery_pointer = details.recoveryPointer;
    this.estimated_tokens = details.estimatedTokens;
    this.max_tokens = details.maxTokens;
  }
}

export function estimateMinimalDigestTokens(params: BuildDigestParams): number {
  const minimalTasks = params.tasks.map((t): TaskResultV1 => ({
    id: t.id,
    status: t.status,
    attempts: t.attempts,
    worker_tier: t.worker_tier,
    changed_files: [],
    ...(t.error ? { error: "... (omitted)" } : {}),
  }));

  const minimalGates = (params.gates ?? []).map((g): GateResultV1 => ({
    id: g.id,
    status: g.status,
    duration_ms: g.duration_ms,
    failing_tests: [],
    ...(g.exit_code !== undefined ? { exit_code: g.exit_code } : {}),
    ...(g.error ? { error: "... (omitted)" } : {}),
  }));

  const unresolved = params.unresolved ?? [];
  const minimalUnresolved = unresolved
    .slice(0, 2)
    .map((u): BatchResponseV1["unresolved"][number] => ({
      code: u.code,
      message:
        u.message.length > 30
          ? u.message.slice(0, 30) + "... [trimmed]"
          : u.message,
      ...(u.task_id ? { task_id: u.task_id } : {}),
      ...(u.gate_id ? { gate_id: u.gate_id } : {}),
      host_decision_required: u.host_decision_required,
    }));
  if (unresolved.length > 2) {
    minimalUnresolved.push({
      code: "INTERNAL_ERROR",
      message: `... (${unresolved.length - 2} more errors omitted)`,
      host_decision_required: true,
    });
  }

  const minimalResponse: BatchResponseV1 = {
    schema_version: "1",
    run_id: params.runId,
    status: params.status,
    summary: params.status,
    tasks: minimalTasks,
    gates: minimalGates,
    unresolved: minimalUnresolved,
    artifacts: [],
    metrics: { ...params.metrics },
    recovery_pointer: {
      run_id: params.runId,
      manifest_artifact_id: "manifest",
      digest_artifact_id: "art_digest_00000000",
    },
  };

  const humanContent = `[agy-orch-mcp] ${params.runId}: ${params.status}.`;
  return estimateTokenCount(
    JSON.stringify({
      content: [{ type: "text", text: humanContent }],
      structuredContent: minimalResponse,
      isError: params.status === "failed",
    }),
  );
}

export function formatBatchSummary(response: BatchResponseV1): string {
  const lines: string[] = [];
  lines.push(`[agy-orch-mcp] Batch ${response.run_id}: ${response.status}.`);
  if (response.summary) {
    lines.push(`Summary: ${response.summary}`);
  }

  if (response.budget_adjustments && response.budget_adjustments.length > 0) {
    lines.push("Budget adjustments (clamped to server limits):");
    for (const adj of response.budget_adjustments) {
      lines.push(
        `  - ${adj.field}: requested ${adj.requested}, applied ${adj.applied}`,
      );
    }
  }

  if (response.tasks && response.tasks.length > 0) {
    lines.push(`Tasks (${response.tasks.length}):`);
    for (const t of response.tasks) {
      const parts: string[] = [];
      if (t.status === "succeeded" || t.status === "integrated") {
        const fileCount = t.changed_files?.length ?? 0;
        parts.push(
          `${t.status} (${t.attempts} att${fileCount > 0 ? `, ${fileCount} files` : ""})`,
        );
      } else {
        parts.push(t.status);
        if (t.failure_class) {
          parts.push(`[${t.failure_class}]`);
        }
        if (t.error) {
          parts.push(`: ${t.error}`);
        }
      }
      lines.push(`  - ${t.id}: ${parts.join(" ")}`);
    }
  }

  if (response.gates && response.gates.length > 0) {
    lines.push(`Gates (${response.gates.length}):`);
    for (const g of response.gates) {
      const parts: string[] = [];
      if (g.status === "passed") {
        parts.push(`passed (${g.duration_ms}ms)`);
      } else {
        parts.push(g.status);
        if (g.exit_code !== undefined && g.exit_code !== 0) {
          parts.push(`(exit ${g.exit_code})`);
        }
        if (g.failing_tests && g.failing_tests.length > 0) {
          parts.push(`failing: ${g.failing_tests.join(", ")}`);
        }
        if (g.error) {
          parts.push(`: ${g.error}`);
        }
      }
      lines.push(`  - ${g.id}: ${parts.join(" ")}`);
    }
  }

  const patchArtifact = response.artifacts?.find((a) => a.kind === "patch");
  if (patchArtifact) {
    lines.push(
      `Patch: stored as artifact '${patchArtifact.id}' (integration/final.patch, ${patchArtifact.byte_size}B). Changes are NOT applied to workspace. Inspect or apply with antigravity_fetch or git apply.`,
    );
  } else if (response.status === "succeeded") {
    lines.push("Patch: no file modifications generated.");
  } else {
    lines.push("Patch: none (batch did not integrate clean changes).");
  }

  if (response.unresolved && response.unresolved.length > 0) {
    lines.push("Unresolved issues:");
    for (const u of response.unresolved) {
      lines.push(`  - [${u.code}] ${u.message}`);
    }
  }

  return lines.join("\n");
}

export function buildDeterministicDigest(
  params: BuildDigestParams,
  store: ArtifactStore,
): { response: BatchResponseV1; humanContent: string } {
  const manifest = store.loadManifest(params.runId);
  const artifacts = (manifest?.artifacts ?? []).map((a) => ({
    id: a.id,
    kind: a.kind,
    byte_size: a.byte_size,
    sha256: a.sha256,
  }));

  const fullResponse: BatchResponseV1 = {
    schema_version: "1",
    run_id: params.runId,
    status: params.status,
    summary: params.summary,
    tasks: params.tasks,
    gates: params.gates ?? [],
    budget_adjustments: params.budget_adjustments,
    unresolved: params.unresolved ?? [],
    artifacts,
    metrics: { ...params.metrics },
    recovery_pointer: {
      run_id: params.runId,
      manifest_artifact_id: "manifest",
      digest_artifact_id: `art_digest_${params.runId}`,
    },
  };

  const digestArtifact = store.saveArtifact({
    runId: params.runId,
    kind: "digest",
    relativePath: "digest.json",
    content: JSON.stringify(fullResponse, null, 2),
    mimeType: "application/json",
  });

  fullResponse.recovery_pointer = {
    run_id: params.runId,
    manifest_artifact_id: "manifest",
    digest_artifact_id: digestArtifact.id,
  };

  const maxTokens = Math.min(2000, Math.max(100, params.maxTokens ?? 1400));

  const boundedResponse: BatchResponseV1 = {
    ...fullResponse,
    tasks: fullResponse.tasks.map((t) => ({ ...t })),
    gates: fullResponse.gates.map((g) => ({ ...g })),
    budget_adjustments: fullResponse.budget_adjustments,
    unresolved: fullResponse.unresolved.map((u) => ({ ...u })),
    artifacts: fullResponse.artifacts.map((a) => ({ ...a })),
    summary: fullResponse.summary,
  };

  const calculatePayload = (resp: BatchResponseV1, human: string) => {
    const mcpPayload = JSON.stringify({
      content: [{ type: "text", text: human }],
      structuredContent: resp,
      isError: resp.status === "failed",
    });
    const structuredPayload = JSON.stringify({ structured: resp, human });
    return mcpPayload.length >= structuredPayload.length
      ? mcpPayload
      : structuredPayload;
  };

  let humanContent = formatBatchSummary(boundedResponse);
  let totalPayloadTokens = estimateTokenCount(
    calculatePayload(boundedResponse, humanContent),
  );

  if (totalPayloadTokens > maxTokens) {
    // Stage 1: Truncate long error messages, summaries, and unresolved messages
    if (boundedResponse.summary.length > 200) {
      boundedResponse.summary =
        boundedResponse.summary.slice(0, 200) + "... (truncated)";
    }
    for (const u of boundedResponse.unresolved) {
      if (u.message.length > 100) {
        u.message = u.message.slice(0, 100) + "... [trimmed]";
      }
    }
    for (const t of boundedResponse.tasks) {
      if (t.error && t.error.length > 100) {
        t.error = t.error.slice(0, 100) + "... [trimmed]";
      }
    }
    // Trim failing_tests and changed_files to at most 3 items, recording omitted count
    for (const g of boundedResponse.gates) {
      if (g.failing_tests && g.failing_tests.length > 3) {
        const omitted = g.failing_tests.length - 3;
        g.failing_tests = g.failing_tests.slice(0, 3);
        g.omitted_tests_count = omitted;
      }
    }
    for (const t of boundedResponse.tasks) {
      if (t.changed_files && t.changed_files.length > 3) {
        const omitted = t.changed_files.length - 3;
        t.changed_files = t.changed_files.slice(0, 3);
        t.omitted_files_count = omitted;
      }
    }
    humanContent = formatBatchSummary(boundedResponse);
    totalPayloadTokens = estimateTokenCount(
      calculatePayload(boundedResponse, humanContent),
    );
  }

  if (totalPayloadTokens > maxTokens) {
    // Stage 2: Prune artifacts list to at most 3 items (never drop task/gate entries)
    if (boundedResponse.artifacts.length > 3) {
      boundedResponse.artifacts = boundedResponse.artifacts.slice(-3);
    }
    totalPayloadTokens = estimateTokenCount(
      calculatePayload(boundedResponse, humanContent),
    );
  }

  if (totalPayloadTokens > maxTokens) {
    // Stage 3: Fully omit details lists while keeping omitted counts and all entries intact
    for (const t of boundedResponse.tasks) {
      if (t.error) {
        t.error = "... (omitted to save budget)";
      }
      if (t.changed_files && t.changed_files.length > 0) {
        t.omitted_files_count =
          (t.omitted_files_count ?? 0) + t.changed_files.length;
        t.changed_files = [];
      }
    }
    for (const g of boundedResponse.gates) {
      if (g.failing_tests && g.failing_tests.length > 0) {
        g.omitted_tests_count =
          (g.omitted_tests_count ?? 0) + g.failing_tests.length;
        g.failing_tests = [];
      }
    }
    for (const u of boundedResponse.unresolved) {
      if (u.message.length > 60) {
        u.message = u.message.slice(0, 60) + "... [trimmed]";
      }
    }
    humanContent = formatBatchSummary(boundedResponse);
    totalPayloadTokens = estimateTokenCount(
      calculatePayload(boundedResponse, humanContent),
    );
  }

  if (totalPayloadTokens > maxTokens) {
    // Stage 4: Extreme budget - strip non-essential artifact metadata and shorten human content
    boundedResponse.artifacts = boundedResponse.artifacts.filter(
      (a) => a.kind === "patch",
    );
    if (boundedResponse.summary.length > 80) {
      boundedResponse.summary =
        boundedResponse.summary.slice(0, 80) + "... [trimmed]";
    }
    humanContent = `[agy-orch-mcp] Batch ${boundedResponse.run_id}: ${boundedResponse.status}.`;
    totalPayloadTokens = estimateTokenCount(
      calculatePayload(boundedResponse, humanContent),
    );
  }

  if (totalPayloadTokens > maxTokens) {
    // Stage 5: Hard cap enforcement - preserve all tasks/gates with status & exit codes, compact strings
    for (const t of boundedResponse.tasks) {
      delete t.stdout_artifact_id;
      delete t.stderr_artifact_id;
      delete t.patch_artifact_id;
      if (t.error) {
        t.error = "... (omitted)";
      }
      t.changed_files = [];
      delete t.omitted_files_count;
    }
    for (const g of boundedResponse.gates) {
      delete g.stdout_artifact_id;
      delete g.stderr_artifact_id;
      if (g.error) {
        g.error = "... (omitted)";
      }
      g.failing_tests = [];
      delete g.omitted_tests_count;
    }
    // Aggregate unresolved if many
    if (boundedResponse.unresolved.length > 2) {
      const omitted = boundedResponse.unresolved.length - 2;
      const firstTwo = boundedResponse.unresolved.slice(0, 2);
      boundedResponse.unresolved = [
        ...firstTwo.map((u) => ({
          ...u,
          message:
            u.message.length > 30
              ? u.message.slice(0, 30) + "... [trimmed]"
              : u.message,
        })),
        {
          code: "INTERNAL_ERROR",
          message: `... (${omitted} more errors omitted; see digest)`,
          host_decision_required: true,
        },
      ];
    } else {
      for (const u of boundedResponse.unresolved) {
        u.message =
          u.message.length > 30
            ? u.message.slice(0, 30) + "... [trimmed]"
            : u.message;
      }
    }
    boundedResponse.summary = boundedResponse.status;
    humanContent = `[agy-orch-mcp] ${boundedResponse.run_id}: ${boundedResponse.status}.`;
    totalPayloadTokens = estimateTokenCount(
      calculatePayload(boundedResponse, humanContent),
    );
  }

  if (totalPayloadTokens > maxTokens) {
    throw new CapacityExceededError({
      runId: params.runId,
      recoveryPointer: fullResponse.recovery_pointer,
      estimatedTokens: totalPayloadTokens,
      maxTokens,
    });
  }

  boundedResponse.metrics.digest_tokens_estimated = totalPayloadTokens;

  return { response: boundedResponse, humanContent };
}
