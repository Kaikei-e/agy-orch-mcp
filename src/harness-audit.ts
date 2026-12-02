import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const RULE_TRIGGERS = ["always_on", "model_decision", "glob", "manual"];

/** The workspace and its ancestors up to the enclosing git root, where agy discovers `.agents/`. */
function harnessDirs(workspace: string): string[] {
  const start = path.resolve(workspace);
  const dirs: string[] = [];
  for (let dir = start; ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (existsSync(path.join(dir, ".git"))) return dirs;
    if (path.dirname(dir) === dir) return [start];
  }
}

function frontmatter(text: string): Map<string, string> | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  const fields = new Map<string, string>();
  for (const line of match[1]!.split(/\r?\n/)) {
    const field = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
    if (field)
      fields.set(field[1]!, field[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  return fields;
}

function ruleProblem(text: string): string | undefined {
  const fields = frontmatter(text);
  if (!fields) return "has no frontmatter";
  const trigger = fields.get("trigger");
  if (!trigger) return "has no `trigger` in its frontmatter";
  if (!RULE_TRIGGERS.includes(trigger))
    return `has trigger \`${trigger}\`, which is not one of ${RULE_TRIGGERS.join(", ")}`;
  if (trigger === "model_decision" && !fields.get("description"))
    return "uses trigger `model_decision` without a `description`";
  if (trigger === "glob" && !fields.get("globs"))
    return "uses trigger `glob` without `globs`";
  return undefined;
}

/**
 * Finds workspace harness files that agy loads silently wrong: rules it drops
 * for missing or invalid frontmatter, and hooks.json files it cannot parse.
 */
export function auditWorkspaceHarness(workspace: string): string[] {
  const warnings: string[] = [];
  const display = (file: string) =>
    path.relative(path.resolve(workspace), file) || file;

  for (const dir of harnessDirs(workspace)) {
    const rulesDir = path.join(dir, ".agents", "rules");
    let entries: string[] = [];
    try {
      entries = readdirSync(rulesDir).filter((name) => name.endsWith(".md"));
    } catch {
      entries = [];
    }
    for (const name of entries.sort()) {
      const file = path.join(rulesDir, name);
      let problem: string | undefined;
      try {
        problem = ruleProblem(readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      if (problem)
        warnings.push(
          `Workspace rule \`${display(file)}\` ${problem}, so agy ignores it. Start the file with \`---\\ntrigger: always_on\\n---\` (or model_decision with a description, glob with globs, or manual).`,
        );
    }

    const hooksFile = path.join(dir, ".agents", "hooks.json");
    let raw: string;
    try {
      raw = readFileSync(hooksFile, "utf8");
    } catch {
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        warnings.push(
          `Workspace hooks \`${display(hooksFile)}\` must be a JSON object of named hook groups; agy will not run them.`,
        );
    } catch (error) {
      warnings.push(
        `Workspace hooks \`${display(hooksFile)}\` is not valid JSON (${error instanceof Error ? error.message : String(error)}); agy will not run them.`,
      );
    }
  }
  return warnings;
}
