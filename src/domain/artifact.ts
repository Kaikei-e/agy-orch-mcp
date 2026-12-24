import * as z from "zod/v4";

export const artifactKindSchema = z.enum([
  "stdout",
  "stderr",
  "patch",
  "manifest",
  "digest",
  "result",
  "events",
  "plan",
  "custom",
]);

export type ArtifactKind = z.infer<typeof artifactKindSchema>;

export const artifactMetadataSchema = z.object({
  id: z.string(),
  kind: artifactKindSchema,
  byte_size: z.number(),
  sha256: z.string(),
  mime_type: z.string(),
  created_at: z.string(),
  relative_path: z.string(),
  task_id: z.string().optional(),
  gate_id: z.string().optional(),
  attempt: z.number().optional(),
  has_secrets: z.boolean().optional(),
  is_binary: z.boolean().optional(),
});

export type ArtifactMetadata = z.infer<typeof artifactMetadataSchema>;
