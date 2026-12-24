#!/usr/bin/env node
// @ts-check
// Drives a private build of agy-orch-mcp over MCP stdio. Run with --help.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const USAGE = `verify.mjs launch [--run ID]
verify.mjs doctor  --run ID
verify.mjs cli     --run ID --as NAME [--worker W] [--env K=V]... -- ARGS...
verify.mjs hook    --run ID --as NAME COMMAND_LINE
verify.mjs drive   --run ID --as NAME [--worker W] [--env K=V]... STEP...
verify.mjs cleanup --run ID

W is cli (default), batch, or live. live runs the real agy with the real HOME.
STEP is JSON, run in order on one server; a JSON array of steps runs in parallel:
  {"list":true}
  {"tool":"antigravity_run","args":{...},"expect":{"status":"SUCCESS"}}
  {"touch":"$RUN/gate.release","after_ms":1500}
Strings expand $WORKSPACE, $RUN and \${N.path}, where N is an earlier step index.
expect maps a result path to an exact value or {"match":"regex"}. Paths descend
into JSON-encoded strings, so response.argv works. Exit code 1 means a mismatch.`;

const repo = realpathSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.."),
);
const base = path.resolve(
  process.env.AGY_VERIFY_ROOT ?? path.join(os.tmpdir(), "agy-orch-mcp-verify"),
);

const z = await import("zod/v4").catch(() =>
  fail(
    "dependencies are missing; run pnpm install --frozen-lockfile in the repo",
  ),
);

const safeName = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "use 1 to 64 letters, digits, - or _")
  .brand("SafeName");
const workerName = z.enum(["cli", "batch", "live"]);
const envPair = z
  .string()
  .regex(/^[^=]+=/, "use K=V")
  .transform((pair) => {
    const split = pair.indexOf("=");
    return { key: pair.slice(0, split), value: pair.slice(split + 1) };
  });

const matcher = z.strictObject({
  match: z.string().refine((source) => {
    try {
      return Boolean(new RegExp(source, "s"));
    } catch {
      return false;
    }
  }),
});
const expectation = z
  .unknown()
  .refine(
    (value) =>
      !(isRecord(value) && "match" in value) ||
      matcher.safeParse(value).success,
    { error: 'use an exact value or {"match":"valid regular expression"}' },
  );
const expect = z.record(z.string(), expectation).default({});
// Strict, because a misspelled "expect" would otherwise pass without a check.
const stepSchema = z.union(
  [
    z.strictObject({ list: z.literal(true), expect }),
    z.strictObject({
      tool: z.string().min(1),
      args: z.record(z.string(), z.unknown()).default({}),
      expect,
    }),
    z.strictObject({
      touch: z.string().min(1),
      after_ms: z.number().nonnegative().default(0),
    }),
  ],
  { error: 'a step has exactly one of "list", "tool" or "touch"' },
);
const groupSchema = z.array(stepSchema).min(1);

const versionFile = z.object({ version: z.string() });
const metaFile = z.object({ source: z.string() });
const processLine = z.object({ pid: z.int().positive() });
const hookEntry = z.object({ command: z.string() });
const hooksFile = z.object({
  "agy-orch-mcp-guard": z.object({
    PreToolUse: z.array(
      z.object({
        matcher: z.string(),
        hooks: z.tuple([hookEntry], hookEntry),
      }),
    ),
  }),
});

/** @typedef {import("zod/v4").infer<typeof safeName>} SafeName */
/** @typedef {import("zod/v4").infer<typeof stepSchema>} Step */
/** @typedef {ReturnType<typeof layout>} Run */
/** @typedef {{ path: string, wanted: unknown, actual: unknown, pass: boolean }} Check */
/**
 * @typedef {object} StepResult
 * @property {number} index
 * @property {Step} step
 * @property {Record<string, unknown>} args
 * @property {string[]} progress
 * @property {Record<string, unknown>} value
 * @property {Check[]} checks
 */

const { values: opts, positionals } = readArgs();
const [command = "", ...rest] = positionals;
const worker = parse(workerName, opts.worker, "--worker");
const envPairs = parse(z.array(envPair), opts.env, "--env");

function readArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        run: { type: "string" },
        as: { type: "string" },
        worker: { type: "string", default: "cli" },
        env: { type: "string", multiple: true, default: [] },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return fail(messageOf(error));
  }
}

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`verify: ${message}`);
  process.exit(2);
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null;
}

/**
 * @template {import("zod/v4").ZodType} S
 * @param {S} schema
 * @param {unknown} input
 * @param {string} label
 * @returns {import("zod/v4").output<S>}
 */
function parse(schema, input, label) {
  const result = schema.safeParse(input);
  return result.success
    ? result.data
    : fail(`${label}: ${z.prettifyError(result.error)}`);
}

/**
 * @param {string} text
 * @param {string} label
 * @returns {unknown}
 */
function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    return fail(`${label} is not JSON: ${messageOf(error)}`);
  }
}

/**
 * @template {import("zod/v4").ZodType} S
 * @param {S} schema
 * @param {string} file
 */
function readJson(schema, file) {
  return parse(schema, parseJson(readFileSync(file, "utf8"), file), file);
}

/**
 * @param {string} bin
 * @param {string[]} args
 */
function sh(bin, args) {
  const result = spawnSync(bin, args, { encoding: "utf8" });
  if (result.error || result.status !== 0)
    fail(
      `${bin} ${args.join(" ")} failed: ${result.error?.message ?? result.stdout + result.stderr}`,
    );
  return result.stdout.trim();
}

/** @param {SafeName} id */
function layout(id) {
  const run = path.join(base, "runs", id);
  return {
    id,
    run,
    app: path.join(run, "app"),
    entry: path.join(run, "app", "dist", "index.js"),
    home: path.join(run, "home"),
    state: path.join(run, "state"),
    tmp: path.join(run, "tmp"),
    workspace: path.join(run, "workspace"),
    workers: path.join(run, "workers.jsonl"),
    servers: path.join(run, "servers.jsonl"),
    meta: path.join(run, "run.json"),
    evidence: path.join(base, "evidence", id),
  };
}

function openRun() {
  const run = layout(parse(safeName, opts.run, "--run"));
  if (!existsSync(run.meta))
    fail(`no run ${run.id} under ${base}; run launch first`);
  return run;
}

function sourceHash() {
  const hash = createHash("sha256");
  const files = readdirSync(path.join(repo, "src"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((file) => file.endsWith(".ts"))
    .sort();
  for (const file of files)
    hash.update(file).update(readFileSync(path.join(repo, "src", file)));
  return hash.digest("hex").slice(0, 16);
}

// The wrapper stays in the worker process, so signals and process groups behave
// as they do with agy, and it logs each process that the server starts.
/**
 * @param {Run} run
 * @param {"cli" | "batch"} fixture
 */
function workerSource(run, fixture) {
  /** @param {string[]} parts */
  const at = (...parts) =>
    JSON.stringify(path.join(repo, "test", "fixtures", ...parts));
  return `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(run.workers)}, JSON.stringify({
  pid: process.pid, cwd: process.cwd(), argv: args,
  guard: process.env.AGY_ORCH_MCP_GUARD ?? null,
}) + "\\n");
const id = args[args.indexOf("--conversation") + 1];
if (args[0] === "acp" && args.includes("--help")) console.log("--stdio");
else if (args[0] === "acp") await import(${at("fake-agy-acp.mjs")});
else if (id === "055a398f-db14-4c5f-abbb-1bf03f8120a7") {
  console.error(\`Error: conversation "\${id}" not found\`);
  process.exit(1);
} else await import(${fixture === "cli" ? at("agy.mjs") : at("batch", "fake-agy.mjs")});
`;
}

function launch() {
  const id = parse(
    safeName,
    opts.run ??
      `${new Date().toISOString().slice(0, 19).replace(/\D/g, "")}-${randomBytes(2).toString("hex")}`,
    "--run",
  );
  const run = layout(id);
  if (existsSync(run.run) || existsSync(run.evidence))
    fail(`run ${id} already exists; choose another id`);
  for (const dir of [run.app, run.home, run.state, run.tmp, run.workspace])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(run.evidence, { recursive: true, mode: 0o700 });

  const source = sourceHash();
  sh(path.join(repo, "node_modules", ".bin", "tsc"), [
    "-p",
    repo,
    "--outDir",
    path.join(run.app, "dist"),
  ]);
  writeFileSync(
    path.join(run.app, "package.json"),
    readFileSync(path.join(repo, "package.json")),
  );
  symlinkSync(
    path.join(repo, "node_modules"),
    path.join(run.app, "node_modules"),
  );
  for (const fixture of workerName.exclude(["live"]).options)
    writeFileSync(
      path.join(run.run, `worker-${fixture}.mjs`),
      workerSource(run, fixture),
      { mode: 0o755 },
    );

  mkdirSync(path.join(run.workspace, "src"));
  writeFileSync(path.join(run.workspace, "README.md"), "# Verify workspace\n");
  writeFileSync(
    path.join(run.workspace, "src", "index.js"),
    "export const initial = true;\n",
  );
  /** @param {string[]} args */
  const git = (...args) => sh("git", ["-C", run.workspace, ...args]);
  git("init", "-q");
  git("config", "user.name", "Verify");
  git("config", "user.email", "verify@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("add", "--all");
  git("commit", "-q", "-m", "seed");

  const meta = {
    id,
    repo,
    revision: sh("git", ["-C", repo, "rev-parse", "HEAD"]),
    source,
  };
  writeFileSync(run.meta, JSON.stringify(meta, null, 2));
  writeFileSync(
    path.join(run.evidence, "run.json"),
    JSON.stringify(meta, null, 2),
  );
  console.log(
    `ready: run ${id}\nworkspace: ${run.workspace}\nevidence: ${run.evidence}`,
  );
}

/** @param {Run} run */
function serverEnv(run) {
  const live = worker === "live";
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(process.env))
    if (
      value !== undefined &&
      (live
        ? !/^(AGY_|CLAUDE)/.test(key)
        : ["PATH", "LANG", "TERM"].includes(key))
    )
      env[key] = value;
  if (!live) {
    env.HOME = run.home;
    env.AGY_MCP_BIN = path.join(run.run, `worker-${worker}.mjs`);
  }
  env.TMPDIR = run.tmp;
  env.XDG_STATE_HOME = run.state;
  env.AGY_MCP_DEFAULT_WORKSPACE = run.workspace;
  env.AGY_MCP_ALLOWED_ROOT = run.workspace;
  for (const { key, value } of envPairs) env[key] = expandText(value, run, []);
  return env;
}

/**
 * @param {unknown} value
 * @param {string} dotted
 * @returns {unknown}
 */
function lookup(value, dotted) {
  let current = value;
  for (const key of dotted.split(".")) {
    if (typeof current === "string") {
      try {
        current = JSON.parse(current);
      } catch {
        return undefined;
      }
    }
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * @param {string} text
 * @param {Run} run
 * @param {StepResult[]} results
 */
function expandText(text, run, results) {
  return text
    .replaceAll("$WORKSPACE", run.workspace)
    .replaceAll("$RUN", run.run)
    .replace(/\$\{(\d+)\.([^}]+)\}/g, (whole, index, dotted) => {
      const found = lookup(results[Number(index)]?.value, dotted);
      if (found === undefined) throw new Error(`${whole} has no value`);
      return typeof found === "string" ? found : JSON.stringify(found);
    });
}

/**
 * @param {Record<string, unknown>} fields
 * @param {Run} run
 * @param {StepResult[]} results
 */
function expandFields(fields, run, results) {
  return Object.fromEntries(
    Object.entries(fields).map(([key, item]) => [
      key,
      expand(item, run, results),
    ]),
  );
}

/**
 * @param {unknown} value
 * @param {Run} run
 * @param {StepResult[]} results
 * @returns {unknown}
 */
function expand(value, run, results) {
  if (typeof value === "string") return expandText(value, run, results);
  if (Array.isArray(value))
    return value.map((item) => expand(item, run, results));
  return isRecord(value) ? expandFields(value, run, results) : value;
}

/**
 * @param {Record<string, unknown>} expected
 * @param {unknown} value
 * @returns {Check[]}
 */
function check(expected, value) {
  return Object.entries(expected).map(([dotted, wanted]) => {
    const actual = lookup(value, dotted);
    const pattern = matcher.safeParse(wanted);
    const pass = pattern.success
      ? new RegExp(pattern.data.match, "s").test(
          typeof actual === "string"
            ? actual
            : (JSON.stringify(actual) ?? "undefined"),
        )
      : isDeepStrictEqual(actual, wanted);
    return { path: dotted, wanted, actual, pass };
  });
}

/** @param {string} file */
const lines = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];

/** @param {Run} run */
function evidenceDir(run) {
  const dir = path.join(run.evidence, parse(safeName, opts.as, "--as"));
  if (existsSync(dir))
    fail(`evidence ${opts.as} already exists; pick a new --as`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** @param {Run} run */
function workspaceState(run) {
  /** @param {string[]} args */
  const git = (...args) => sh("git", ["-C", run.workspace, ...args]);
  return `$ git status --short\n${git("status", "--short")}\n$ git worktree list\n${git("worktree", "list")}\n$ git log --oneline --all\n${git("log", "--oneline", "--all")}\n`;
}

function cli() {
  const run = openRun();
  // Live uses the user's HOME, so installing would point their hooks at this run.
  if (worker === "live" && rest.some((arg) => /guard/.test(arg)))
    fail("guard install and uninstall are refused with --worker live");
  const env = serverEnv(run);
  const dir = evidenceDir(run);
  const result = spawnSync(process.execPath, [run.entry, ...rest], {
    cwd: run.workspace,
    env,
    encoding: "utf8",
    input: "",
    timeout: 60_000,
  });
  const transcript = `$ agy-orch-mcp ${rest.join(" ")}\n--- stdout\n${result.stdout}--- stderr\n${result.stderr}--- exit ${result.status}\n`;
  writeFileSync(path.join(dir, "transcript.txt"), transcript);
  process.stdout.write(`${transcript}evidence: ${dir}\n`);
  process.exitCode = result.status ?? 1;
}

// Runs the installed PreToolUse hook command the way agy does for run_command.
function hook() {
  const run = openRun();
  const hooksPath = path.join(run.home, ".gemini", "config", "hooks.json");
  if (!existsSync(hooksPath))
    fail("no guard installed; run: cli --run ID --as NAME -- --install-guard");
  const installed = readJson(hooksFile, hooksPath)["agy-orch-mcp-guard"];
  const entry = installed.PreToolUse.find(
    (item) => item.matcher === "run_command",
  );
  if (!entry) fail(`no run_command hook in ${hooksPath}`);
  const hookCommand = entry.hooks[0].command;
  const env = { ...serverEnv(run), AGY_ORCH_MCP_GUARD: "1" };
  const dir = evidenceDir(run);
  const input = JSON.stringify({
    toolCall: { name: "run_command", args: { CommandLine: rest.join(" ") } },
  });
  const result = spawnSync("sh", ["-c", hookCommand], {
    cwd: run.workspace,
    env,
    encoding: "utf8",
    input,
    timeout: 10_000,
  });
  const transcript = `$ ${hookCommand}\n--- stdin\n${input}\n--- stdout\n${result.stdout}--- stderr\n${result.stderr}--- exit ${result.status}\n`;
  writeFileSync(path.join(dir, "transcript.txt"), transcript);
  process.stdout.write(`${transcript}evidence: ${dir}\n`);
  process.exitCode = result.status ?? 1;
}

async function drive() {
  const run = openRun();
  const groups = rest.map((text, position) => {
    const label = `STEP argument ${position + 1}`;
    const input = parseJson(text, label);
    return parse(groupSchema, Array.isArray(input) ? input : [input], label);
  });
  if (!groups.length) fail("drive needs at least one STEP");
  const env = serverEnv(run);
  const dir = evidenceDir(run);
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } =
    await import("@modelcontextprotocol/client/stdio");

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [run.entry],
    cwd: run.workspace,
    stderr: "pipe",
    env,
  });
  transport.stderr?.on("data", (chunk) =>
    appendFileSync(path.join(dir, "server-stderr.log"), chunk),
  );
  const client = new Client({ name: "agy-orch-mcp-verify", version: "1.0.0" });
  const workersBefore = lines(run.workers).length;
  /** @type {StepResult[]} */
  const results = [];
  let connected = false;

  /**
   * @param {Step} step
   * @param {Record<string, unknown>} args
   * @param {string[]} progress
   * @returns {Promise<Record<string, unknown>>}
   */
  async function perform(step, args, progress) {
    if ("touch" in step) {
      const file = expandText(step.touch, run, results);
      await delay(step.after_ms);
      writeFileSync(file, "");
      return { touched: file };
    }
    if ("list" in step) {
      const { tools } = await client.listTools();
      return {
        server: client.getServerVersion(),
        names: tools.map((tool) => tool.name).sort(),
        tools,
      };
    }
    const result = await client.callTool(
      { name: step.tool, arguments: args },
      {
        timeout: 1_000_000,
        onprogress: (update) => progress.push(update.message ?? ""),
      },
    );
    const [first] = result.content;
    const value = isRecord(result.structuredContent)
      ? result.structuredContent
      : { text: first?.type === "text" ? first.text : undefined };
    return { ...value, isError: Boolean(result.isError) };
  }

  /**
   * @param {Step} step
   * @param {number} index
   */
  async function runStep(step, index) {
    /** @type {string[]} */
    const progress = [];
    let args = "tool" in step ? step.args : {};
    let expected = "expect" in step ? step.expect : {};
    /** @type {Record<string, unknown>} */
    let value;
    try {
      args = expandFields(args, run, results);
      expected = expandFields(expected, run, results);
      value = await perform(step, args, progress);
    } catch (error) {
      value = { exception: String(error) };
      if (!("exception" in expected))
        expected = { ...expected, exception: undefined };
    }
    const checks = check(expected, value);
    results[index] = { index, step, args, progress, value, checks };
  }

  try {
    await client.connect(transport);
    connected = true;
    appendFileSync(run.servers, `${JSON.stringify({ pid: transport.pid })}\n`);
    for (const group of groups) {
      const start = results.length;
      await Promise.all(group.map((step, i) => runStep(step, start + i)));
    }
  } catch (error) {
    console.error(
      `verify: ${connected ? "drive stopped" : "server did not connect"}: ${messageOf(error)}`,
    );
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }

  writeFileSync(
    path.join(dir, "transcript.json"),
    JSON.stringify({ worker, env: opts.env, steps: results }, null, 2),
  );
  writeFileSync(
    path.join(dir, "workers.jsonl"),
    lines(run.workers)
      .slice(workersBefore)
      .map((line) => `${line}\n`)
      .join(""),
  );
  writeFileSync(path.join(dir, "workspace.txt"), workspaceState(run));

  for (const entry of results) {
    const { tools, ...shown } = entry.value;
    const text = JSON.stringify(shown);
    console.log(
      `[${entry.index}] ${"tool" in entry.step ? entry.step.tool : "list" in entry.step ? "tools/list" : "touch"} ${text.length > 1500 ? `${text.slice(0, 1500)}… (see transcript.json)` : text}`,
    );
    for (const item of entry.checks)
      console.log(
        `    ${item.pass ? "PASS" : "FAIL"} ${item.path} = ${(JSON.stringify(item.actual) ?? "undefined").slice(0, 200)}${item.pass ? "" : ` (wanted ${JSON.stringify(item.wanted)})`}`,
      );
  }
  const complete = results.length === groups.flat().length;
  const passed =
    complete && results.every((entry) => entry.checks.every((c) => c.pass));
  console.log(`${passed ? "OK" : "FAILED"}\nevidence: ${dir}`);
  process.exitCode = passed ? 0 : 1;
}

// A pid counts as ours only while its command line still names this run.
/** @param {Run} run */
function ownedProcesses(run) {
  const pids = [run.servers, run.workers].flatMap((file) =>
    lines(file).map(
      (line) => parse(processLine, parseJson(line, file), file).pid,
    ),
  );
  return [...new Set(pids)].filter((pid) =>
    spawnSync("ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    }).stdout?.includes(run.run + path.sep),
  );
}

function doctor() {
  const run = openRun();
  const meta = readJson(metaFile, run.meta);
  const version = spawnSync(process.execPath, [run.entry, "--version"], {
    encoding: "utf8",
  });
  const expected = readJson(
    versionFile,
    path.join(repo, "package.json"),
  ).version;
  const dirty = sh("git", ["-C", run.workspace, "status", "--short"]);
  const leftovers = ownedProcesses(run);
  /** @type {[name: string, pass: boolean, detail: string][]} */
  const checks = [
    ["build starts", version.status === 0, version.stderr.trim()],
    [
      "version matches package.json",
      version.stdout.trim() === expected,
      `${version.stdout.trim()} vs ${expected}`,
    ],
    [
      "build matches current src",
      meta.source === sourceHash(),
      "src changed since launch; launch a new run",
    ],
    ["workspace is clean", dirty === "", dirty],
    [
      "no process left from this run",
      leftovers.length === 0,
      leftovers.join(", "),
    ],
  ];
  for (const [name, pass, detail] of checks)
    console.log(
      `${pass ? "PASS" : "FAIL"} ${name}${pass ? "" : `: ${detail}`}`,
    );
  process.exitCode = checks.every(([, pass]) => pass) ? 0 : 1;
}

function cleanup() {
  const run = openRun();
  for (const pid of ownedProcesses(run)) {
    process.kill(pid, "SIGKILL");
    console.log(`killed leftover pid ${pid}`);
  }
  rmSync(run.run, { recursive: true, force: true });
  console.log(`removed: ${run.run}\nevidence kept: ${run.evidence}`);
}

const commands = new Map(
  Object.entries({ launch, doctor, cli, hook, drive, cleanup }),
);
const selected = commands.get(command);
if (opts.help || !selected) {
  console.log(USAGE);
  process.exitCode = opts.help ? 0 : 2;
} else await selected();
