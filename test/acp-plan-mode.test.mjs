import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AcpPool, runAgyViaAcp } from "../dist/acp/index.js";
import { isReadOnlyCommand } from "../dist/read-only-command.js";

const FAKE_ACP_BIN = fileURLToPath(
  new URL("./fixtures/fake-agy-acp.mjs", import.meta.url),
);

function makeTempDir(t, prefix = "agy-plan-test-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeGitWorkspace(t) {
  const dir = makeTempDir(t, "agy-plan-git-");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  writeFileSync(path.join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function setup(t, allow, overrides = {}) {
  const tmp = makeTempDir(t);
  const workspace = makeGitWorkspace(t);
  const envRoot = path.join(tmp, "env");
  const cacheRoot = path.join(tmp, "cache");
  mkdirSync(envRoot, { recursive: true });
  mkdirSync(cacheRoot, { recursive: true });
  const permissionSettingsPath = path.join(tmp, "agy-settings.json");
  writeFileSync(
    permissionSettingsPath,
    JSON.stringify({ permissions: { allow, deny: [] } }),
  );
  const config = {
    bin: FAKE_ACP_BIN,
    defaultWorkspace: workspace,
    defaultModel: "gemini-4-neon-high",
    subagentModel: "gemini-4-hydrogen-high",
    maxBufferBytes: 8 * 1024 * 1024,
    maxConcurrent: 8,
    allowFullAutonomy: false,
    guard: true,
    envIsolation: "off",
    envRoot,
    cacheRoot,
    hooksPath: path.join(tmp, "hooks.json"),
    permissionSettingsPath,
    tempBaseDir: path.join(tmp, "acp-temp"),
    ...overrides,
  };
  const pool = new AcpPool({
    maxConcurrent: 8,
    idleTimeoutMs: 60_000,
    closeGraceMs: 500,
    tempBaseDir: path.join(tmp, "acp-temp"),
  });
  t.after(async () => {
    await pool.close();
  });
  const run = (command, extra = {}) =>
    runAgyViaAcp(
      {
        prompt: `permission-command:${command}`,
        workspace,
        autonomy: "safe",
        mode: "plan",
        ...extra,
      },
      config,
      pool,
    );
  return { run };
}

test("isReadOnlyCommand accepts inspection commands and rejects writers", () => {
  for (const command of [
    "find . -maxdepth 3 -name '*.go'",
    "find cmd internal -type f -name '*.go' | sort",
    "git status -sb && find . -maxdepth 4 -not -path './.git/*'",
    "go test ./cmd/... -run Plugin -count=1 -v",
    "go -C sub vet ./...",
    "cd app && go vet ./...",
    "git --no-pager log --oneline -n 5",
    "git -C ../Alt show HEAD:docdag.yaml",
    "git branch --show-current",
    "git stash list",
    "sed -n 1,80p docs/ADR/0001.md",
    "rg -l docdag /tmp/x",
    "bash -n scripts/a.sh",
    "time go test ./...",
    "cargo test",
  ]) {
    assert.equal(isReadOnlyCommand(command), true, command);
  }
  for (const command of [
    "go build ./...",
    "go test -c -o /tmp/x ./pkg",
    "go test -coverprofile=c.out ./...",
    "go env -w GOFLAGS=-mod=mod",
    "find . -name '*.tmp' -delete",
    "find . -exec rm {} ;",
    "sed -i s/a/b/ file",
    "sed -ni p file",
    "sort -o out.txt in.txt",
    "git commit -m x",
    "git branch feature",
    "git stash",
    "git diff --output=patch.diff",
    "git push origin main",
    "cat file > copy",
    "echo $(id)",
    "rm -rf tmp",
    "FOO=1 go test ./...",
    "npm test",
    "bash scripts/a.sh",
    "awk '{print}' file",
  ]) {
    assert.equal(isReadOnlyCommand(command), false, command);
  }
});

test("plan mode runs allow-listed read-only commands and names the reason when it refuses", async (t) => {
  const { run } = setup(t, [
    "command(go)",
    "command(find)",
    "command(sort)",
    "command(git)",
  ]);

  for (const command of [
    "go test ./cmd/... -run Plugin -count=1 -v",
    "go vet ./...",
    "find . -maxdepth 3 -name '*.go'",
    "find cmd internal -type f -name '*.go' | sort",
  ]) {
    const res = await run(command);
    assert.equal(res.ok, true, `${command} should be approved in plan mode`);
    assert.equal(res.response, "Approved via allow-once-1");
  }

  const build = await run("go build ./...");
  assert.equal(build.status, "PERMISSION_DENIED");
  assert.equal(build.deniedActions?.[0]?.reason, "plan-mode");
  assert.match(build.error ?? "", /mode=plan approves only read-only/);
  assert.doesNotMatch(build.error ?? "", /add its prefix/);

  const notListed = await run("rg -n docdag .");
  assert.equal(notListed.status, "PERMISSION_DENIED");
  assert.equal(notListed.deniedActions?.[0]?.reason, "not-allow-listed");
  assert.match(notListed.error ?? "", /not covered by permissions\.allow/);

  const redirected = await run("go test ./... > test.log");
  assert.equal(redirected.status, "PERMISSION_DENIED");
  assert.equal(redirected.deniedActions?.[0]?.reason, "plan-mode");
});

test("plan mode refuses allow-listed curl and points web reads to search_web", async (t) => {
  const { run } = setup(t, ["command(curl)"]);

  const fetched = await run("curl -fsSL https://example.com");
  assert.equal(fetched.status, "PERMISSION_DENIED");
  assert.equal(fetched.deniedActions?.[0]?.reason, "plan-mode");
  assert.match(fetched.error ?? "", /search_web, its domain argument set/);
});

test("full autonomy in plan mode still refuses commands that write", async (t) => {
  const { run } = setup(t, [], { allowFullAutonomy: true });

  const inspect = await run("git log --oneline -n 3", { autonomy: "full" });
  assert.equal(inspect.ok, true);

  const remove = await run("rm -rf tmp", { autonomy: "full" });
  assert.equal(remove.status, "PERMISSION_DENIED");
  assert.equal(remove.deniedActions?.[0]?.reason, "plan-mode");
});

test("accept-edits keeps the allow-list contract and labels the denial", async (t) => {
  const { run } = setup(t, ["command(go)"]);

  const allowed = await run("go build ./...", { mode: "accept-edits" });
  assert.equal(allowed.ok, true);

  const denied = await run("rm -rf tmp", { mode: "accept-edits" });
  assert.equal(denied.status, "PERMISSION_DENIED");
  assert.equal(denied.deniedActions?.[0]?.reason, "not-allow-listed");

  const pushed = await run("git push origin main", { mode: "accept-edits" });
  assert.equal(pushed.status, "PERMISSION_DENIED");
  assert.equal(pushed.deniedActions?.[0]?.reason, "remote-mutation");
});
