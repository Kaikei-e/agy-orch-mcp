import { evaluateCommand } from "./guard.js";
import { splitUnquotedOperators } from "./preflight.js";

const READ_ONLY_COMMANDS = new Set([
  "basename",
  "cat",
  "cd",
  "cmp",
  "date",
  "diff",
  "dirname",
  "du",
  "echo",
  "egrep",
  "fgrep",
  "file",
  "grep",
  "head",
  "jq",
  "ls",
  "pwd",
  "realpath",
  "rg",
  "shellcheck",
  "stat",
  "tail",
  "tree",
  "true",
  "uniq",
  "wc",
  "which",
]);

const FIND_ACTIONS_THAT_WRITE = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

const READ_ONLY_GIT = new Set([
  "blame",
  "cat-file",
  "check-ignore",
  "describe",
  "diff",
  "for-each-ref",
  "grep",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-ref",
  "status",
]);

const GIT_LISTING_ONLY: Record<string, ReadonlySet<string>> = {
  branch: new Set([
    "-a",
    "-r",
    "-l",
    "-v",
    "-vv",
    "--list",
    "--all",
    "--show-current",
  ]),
  stash: new Set(["list"]),
  worktree: new Set(["list"]),
  remote: new Set(["-v", "--verbose"]),
};

const GO_TEST_FLAGS_THAT_WRITE = [
  "-c",
  "-o",
  "-coverprofile",
  "-cpuprofile",
  "-memprofile",
  "-blockprofile",
  "-mutexprofile",
  "-trace",
  "-outputdir",
  "-fuzz",
];

function words(segment: string): string[] {
  const out: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && i + 1 < segment.length)
        current += segment[++i]!;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[++i]!;
      inWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) out.push(current);
      current = "";
      inWord = false;
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (inWord) out.push(current);
  return out;
}

function goTestWrites(args: readonly string[]): boolean {
  return args.some((arg) =>
    GO_TEST_FLAGS_THAT_WRITE.some(
      (flag) =>
        arg === flag ||
        arg.startsWith(`${flag}=`) ||
        arg === `-${flag}` ||
        arg.startsWith(`-${flag}=`),
    ),
  );
}

function readOnlyGo(args: readonly string[]): boolean {
  let i = 0;
  while (args[i] === "-C") i += 2;
  const [sub, ...rest] = args.slice(i);
  switch (sub) {
    case "vet":
    case "list":
    case "version":
    case "doc":
      return true;
    case "test":
      return !goTestWrites(rest);
    case "env":
      return !rest.some((arg) => arg === "-w" || arg === "-u");
    default:
      return false;
  }
}

function readOnlyGit(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "-C") {
      i += 2;
      continue;
    }
    if (arg === "--no-pager" || arg === "-P") {
      i++;
      continue;
    }
    break;
  }
  const [sub, ...rest] = args.slice(i);
  if (sub === undefined) return false;
  if (READ_ONLY_GIT.has(sub)) {
    return !rest.some(
      (arg) => arg === "--output" || arg.startsWith("--output="),
    );
  }
  const listing = GIT_LISTING_ONLY[sub];
  if (!listing) return false;
  if (sub === "branch" || sub === "remote")
    return rest.every((arg) => listing.has(arg));
  return rest.length > 0 && listing.has(rest[0]!) && rest.length === 1;
}

function readOnlySegment(segmentWords: readonly string[]): boolean {
  let start = 0;
  while (segmentWords[start] === "time") start++;
  const [cmd, ...args] = segmentWords.slice(start);
  if (cmd === undefined || /^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd)) return false;
  if (READ_ONLY_COMMANDS.has(cmd)) return true;
  switch (cmd) {
    case "find":
      return !args.some((arg) => FIND_ACTIONS_THAT_WRITE.has(arg));
    case "sed":
      return !args.some(
        (arg) =>
          arg === "--in-place" ||
          arg.startsWith("--in-place=") ||
          /^-[A-Za-z]*i/.test(arg),
      );
    case "sort":
      return !args.some(
        (arg) =>
          arg === "-o" ||
          arg.startsWith("--output") ||
          /^-[A-Za-z]*o/.test(arg),
      );
    case "bash":
    case "sh":
      return args[0] === "-n";
    case "git":
      return readOnlyGit(args);
    case "go":
      return readOnlyGo(args);
    case "cargo":
      return (
        args[0] === "check" ||
        args[0] === "test" ||
        args[0] === "tree" ||
        args[0] === "metadata"
      );
    default:
      return false;
  }
}

/**
 * True when every segment of `commandLine` only inspects the workspace: the
 * shape `plan` mode may run. Redirections, substitutions and remote commands
 * never qualify, whatever the command.
 */
export function isReadOnlyCommand(commandLine: string): boolean {
  if (evaluateCommand(commandLine).decision === "deny") return false;
  const segments = splitUnquotedOperators(commandLine);
  if (segments.length === 0) return false;
  return segments.every((segment) => readOnlySegment(words(segment)));
}
