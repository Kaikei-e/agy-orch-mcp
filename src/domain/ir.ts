import * as z from "zod/v4";
import type {
  batchRequestSchema,
  fetchRequestSchema,
} from "../validation/schema.js";
import { artifactMetadataSchema, type ArtifactKind } from "./artifact.js";
import type { FailureClass } from "./failure.js";
import type { GateResultV1 } from "./gate.js";
import type { BudgetAdjustment } from "./limits.js";
import { taskStatusSchema, type TaskResultV1 } from "./task.js";

export * from "./artifact.js";
export * from "./failure.js";
export * from "./gate.js";
export * from "./limits.js";
export * from "./task.js";

export type BatchRequestV1 = z.infer<typeof batchRequestSchema> & {
  budget_adjustments?: BudgetAdjustment[];
};

export type BudgetV1 = NonNullable<BatchRequestV1["budget"]>;

export interface BatchResponseV1 {
  schema_version: "1";
  run_id: string;
  status: "succeeded" | "partial" | "failed" | "needs_host";
  summary: string;
  tasks: TaskResultV1[];
  gates: GateResultV1[];
  budget_adjustments?: BudgetAdjustment[];
  unresolved: Array<{
    code: FailureClass;
    message: string;
    task_id?: string;
    gate_id?: string;
    host_decision_required: boolean;
  }>;
  artifacts: Array<{
    id: string;
    kind: ArtifactKind;
    byte_size: number;
    sha256: string;
  }>;
  metrics: {
    duration_ms: number;
    worker_calls: number;
    retries: number;
    escalations: number;
    raw_output_bytes: number;
    digest_tokens_estimated: number;
  };
  recovery_pointer?: {
    run_id: string;
    manifest_artifact_id: string;
    digest_artifact_id: string;
  };
}

export type FetchRequestV1 = z.infer<typeof fetchRequestSchema>;

export interface FetchResponseV1 {
  schema_version: "1";
  run_id: string;
  artifact: {
    id: string;
    kind: ArtifactKind;
    byte_size: number;
    sha256: string;
    mime_type: string;
    is_binary: boolean;
    has_secrets: boolean;
  };
  range?: {
    start_line: number;
    lines_returned: number;
    total_lines: number;
    bytes_returned: number;
    truncated: boolean;
    next_byte_offset?: number;
  };
  content?: string;
  notice?: string;
}

export const runManifestSchema = z.object({
  manifest_version: z.literal("1"),
  run_id: z.string(),
  server_version: z.string(),
  schema_version: z.literal("1"),
  artifact_layout_version: z.literal("1"),
  created_at: z.string(),
  updated_at: z.string(),
  base_revision: z.string(),
  status: z.enum([
    "running",
    "succeeded",
    "partial",
    "failed",
    "needs_host",
    "interrupted",
    "cancelled",
  ]),
  workspace_root: z.string(),
  artifacts: z.array(artifactMetadataSchema),
  tasks: z.record(
    z.string(),
    z.object({ status: taskStatusSchema, attempts: z.number() }),
  ),
  gates: z.record(z.string(), z.object({ status: z.string() })),
  metrics: z.record(z.string(), z.unknown()).optional(),
  pinned: z.boolean().optional(),
  owner_pid: z.number().optional(),
  trace_id: z.string().optional(),
});

export type RunManifestV1 = z.infer<typeof runManifestSchema>;
