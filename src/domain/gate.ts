import type * as z from "zod/v4";
import type { gateSpecSchema } from "../validation/schema.js";

export type GateStatus =
  | "pending"
  | "ready"
  | "running"
  | "passed"
  | "failed"
  | "timed_out"
  | "skipped";

export type GateSpecV1 = z.infer<typeof gateSpecSchema>;

export interface GateResultV1 {
  id: string;
  status: GateStatus;
  exit_code?: number | null;
  duration_ms: number;
  stdout_artifact_id?: string;
  stderr_artifact_id?: string;
  failing_tests?: string[];
  omitted_tests_count?: number;
  error?: string;
}
