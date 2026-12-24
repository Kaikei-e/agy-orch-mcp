import * as z from "zod/v4";
import { MAX_TURN_SECONDS } from "../agy.js";
import type { BatchRequestV1, FetchRequestV1 } from "../domain/ir.js";
import { validateModelSlug } from "../policy.js";
import { validateDag, patternsOverlap } from "./dag.js";
import { resolveEffectiveBudget, type ServerLimits } from "../domain/limits.js";

const noNul = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !v.includes("\0"), "Must not contain NUL bytes");

const identifier = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-zA-Z0-9_-]+$/,
    "Identifier must contain only letters, numbers, underscores, or hyphens",
  );

// Glob check: allow exact path or /* or /**
const globPattern = z
  .string()
  .min(1)
  .max(1024)
  .refine((v) => {
    if (v.includes("\0")) return false;
    return true;
  }, "Invalid glob");

export const taskSpecSchema = z
  .object({
    id: identifier,
    objective: noNul(32_000).refine(
      (v) => v.trim().length > 0,
      "Objective cannot be blank",
    ),
    after: z.array(identifier).optional(),
    scope: z
      .object({
        include: z
          .array(globPattern)
          .min(1, "scope.include must contain at least one pattern"),
        exclude: z.array(globPattern).optional(),
      })
      .strict(),
    owns: z.array(globPattern).min(1, "owns must contain at least one pattern"),
    acceptance: z.array(noNul(4_096)).optional(),
    worker: z
      .object({
        tier: z.enum(["fast", "reasoning"]).optional(),
        model: z
          .string()
          .max(200)
          .refine((v) => {
            try {
              validateModelSlug(v, "model");
              return true;
            } catch {
              return false;
            }
          }, "Invalid model slug")
          .optional(),
        timeout_ms: z
          .number()
          .int()
          .min(1_000)
          .max(MAX_TURN_SECONDS * 1_000)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const gateSpecSchema = z
  .object({
    id: identifier,
    after: z.array(identifier),
    command: z
      .array(noNul(4_096))
      .min(1, "gate command must contain at least one executable/argument"),
    cwd: noNul(1_024).optional(),
    timeout_ms: z.number().int().min(1_000).max(3_600_000).optional(),
    on_fail: z
      .object({
        repair_attempts: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe(
            "Repair task attempts for this gate. Overrides the default of 1 and cannot exceed budget.max_repair_attempts or the server limit.",
          ),
      })
      .strict()
      .optional(),
  })
  .strict();

export const batchRequestSchema = z
  .object({
    schema_version: z.literal("1"),
    workspace: z
      .object({
        root: noNul(4_096).describe(
          "Absolute path to clean git repository root",
        ),
        base_revision: noNul(256)
          .optional()
          .describe("Base git revision (commit/branch/tag), defaults to HEAD"),
        dirty_policy: z
          .enum(["reject"])
          .default("reject")
          .describe(
            "Must be 'reject'. Dirty working directories are rejected.",
          ),
      })
      .strict(),
    tasks: z
      .array(taskSpecSchema)
      .min(1, "tasks must contain at least one task")
      .max(20),
    gates: z.array(gateSpecSchema).max(10).optional(),
    budget: z
      .object({
        max_worker_calls: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe(
            "Max worker CLI calls across all tasks (clamped to server limit if exceeded)",
          ),
        max_repair_attempts: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe(
            "Max repair task attempts per failing gate (clamped to server limit if exceeded)",
          ),
        max_parallelism: z
          .number()
          .int()
          .min(1)
          .max(16)
          .optional()
          .describe(
            "Max concurrent worker worktrees (clamped to server limit if exceeded)",
          ),
        wall_time_ms: z
          .number()
          .int()
          .min(10_000)
          .max(7_200_000)
          .optional()
          .describe(
            "Total execution wall-time deadline in ms up to 7200000 (2h) (clamped to server limit if exceeded)",
          ),
      })
      .strict()
      .optional(),
    return: z
      .object({
        mode: z.literal("digest").default("digest"),
        max_tokens: z.number().int().min(100).max(2_000).default(1_400),
      })
      .strict()
      .optional(),
  })
  .strict();

const MAX_PAYLOAD_BYTES = 1024 * 1024;

export const selectorRegex =
  /^(task:[a-zA-Z0-9_-]+:(stdout|stderr|patch)|gate:[a-zA-Z0-9_-]+:(stdout|stderr)|manifest|digest|request|plan|events)$/;

export const fetchRequestSchema = z
  .object({
    schema_version: z.literal("1"),
    run_id: noNul(200),
    artifact_id: noNul(200).optional(),
    selector: z
      .string()
      .regex(
        selectorRegex,
        "selector must match 'task:<id>:(stdout|stderr|patch)', 'gate:<id>:(stdout|stderr)', 'manifest', 'digest', 'request', 'plan', or 'events'",
      )
      .optional(),
    start_line: z.number().int().min(1).default(1).optional(),
    max_lines: z.number().int().min(1).max(1_000).default(100).optional(),
    max_bytes: z
      .number()
      .int()
      .min(1)
      .max(2 * 1024 * 1024)
      .optional(),
    byte_offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "Byte position to read from. start_line, lines_returned and total_lines then count from this position.",
      ),
  })
  .strict()
  .refine(
    (data) =>
      (data.artifact_id !== undefined) !== (data.selector !== undefined),
    {
      message: "Exactly one of 'artifact_id' or 'selector' must be provided",
      path: ["artifact_id"],
    },
  );

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

export function validateGlobPatterns(patterns: string[], field: string) {
  for (const p of patterns) {
    if (!/^([a-zA-Z0-9_\-\.\/]+)(\/\*|\/\*\*|\*)?$/.test(p)) {
      if (p.includes("**") && !p.endsWith("/**")) {
        throw new Error(
          `Invalid glob in ${field}: ${p}. Only exact paths, /*, or /** are supported.`,
        );
      }
    }
  }
}

function computeRecursiveSize(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (typeof value === "number" || typeof value === "boolean") return 8;
  if (typeof value !== "object" || value === null) return 0;
  let size = 0;
  for (const [key, child] of Object.entries(value)) {
    size += Buffer.byteLength(key, "utf8") + computeRecursiveSize(child);
  }
  return size;
}

export function isPatternContained(child: string, parent: string): boolean {
  let normChild = child.replace(/\\/g, "/").replace(/\/+/g, "/").trim();
  let normParent = parent.replace(/\\/g, "/").replace(/\/+/g, "/").trim();

  if (normParent.endsWith("/")) {
    normParent = normParent + "**";
  }
  if (normChild.endsWith("/")) {
    normChild = normChild + "**";
  }

  if (normParent === "**" || normParent === normChild) {
    return true;
  }

  // If parent is a directory wildcard: "dir/**"
  if (normParent.endsWith("/**")) {
    const parentBase = normParent.slice(0, -3);
    if (normChild === parentBase || normChild.startsWith(parentBase + "/")) {
      return true;
    }
  }

  // If parent is single-level wildcard: "dir/*"
  if (normParent.endsWith("/*")) {
    const parentBase = normParent.slice(0, -2);
    if (normChild === normParent) return true;
    if (normChild.startsWith(parentBase + "/")) {
      const remainder = normChild.slice(parentBase.length + 1);
      if (!remainder.includes("/")) {
        return true;
      }
    }
  }

  // Exact path match
  const cleanParent = normParent.replace(/\/+$/, "");
  const cleanChild = normChild.replace(/\/+$/, "");
  return cleanChild === cleanParent;
}

export function validateBatchRequest(
  raw: unknown,
  serverLimits?: ServerLimits,
): BatchRequestV1 {
  const parseResult = batchRequestSchema.safeParse(raw);
  if (!parseResult.success) {
    throw new Error(
      `Invalid BatchRequest: ${formatZodError(parseResult.error)}`,
    );
  }
  const req: BatchRequestV1 = parseResult.data;

  if (computeRecursiveSize(raw) > MAX_PAYLOAD_BYTES) {
    throw new Error(`Payload exceeds size limit of ${MAX_PAYLOAD_BYTES} bytes`);
  }

  const errors: string[] = [];
  const checkGlobs = (patterns: string[], field: string) => {
    try {
      validateGlobPatterns(patterns, field);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  };

  for (const t of req.tasks) {
    checkGlobs(t.scope.include, `tasks.${t.id}.scope.include`);
    checkGlobs(t.scope.exclude ?? [], `tasks.${t.id}.scope.exclude`);
    checkGlobs(t.owns, `tasks.${t.id}.owns`);

    for (const own of t.owns) {
      const isIncluded = t.scope.include.some((inc) =>
        isPatternContained(own, inc),
      );
      if (!isIncluded) {
        errors.push(
          `Task '${t.id}': owns path ${own} is not within scope.include`,
        );
      }
      if (
        t.scope.exclude &&
        t.scope.exclude.some((exc) => patternsOverlap(own, exc))
      ) {
        errors.push(
          `Task '${t.id}': owns path ${own} overlaps with scope.exclude`,
        );
      }
    }
  }

  const dagResult = validateDag(req.tasks, req.gates);
  if (!dagResult.valid) {
    errors.push(`DAG validation failed: ${dagResult.errors.join("; ")}`);
  }

  if (serverLimits) {
    if (req.tasks.length > serverLimits.maxTasks) {
      errors.push(
        `Task count (${req.tasks.length}) exceeds server limit (${serverLimits.maxTasks})`,
      );
    }
    if (req.gates && req.gates.length > serverLimits.maxGates) {
      errors.push(
        `Gate count (${req.gates.length}) exceeds server limit (${serverLimits.maxGates})`,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(`Validation failed: ${errors.join("; ")}`);
  }

  if (serverLimits && req.budget) {
    const { effective, adjustments } = resolveEffectiveBudget(
      req.budget,
      serverLimits,
    );
    req.budget = effective;
    if (adjustments.length > 0) {
      req.budget_adjustments = adjustments;
    }
  }

  return req;
}

export function validateFetchRequest(raw: unknown): FetchRequestV1 {
  const parseResult = fetchRequestSchema.safeParse(raw);
  if (!parseResult.success) {
    throw new Error(
      `Invalid FetchRequest: ${formatZodError(parseResult.error)}`,
    );
  }
  return parseResult.data;
}
