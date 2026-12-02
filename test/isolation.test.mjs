import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  isolatedEnv,
  pruneEnvRoots,
  pruneSandboxEnvRoot,
  removeIsolatedEnv,
  resolveSandboxTempBase,
  sandboxSafeRoots,
  sandboxTempBasePath,
} from "../dist/isolation.js";

test("isolatedEnv off mode returns empty object and creates no directories", (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-off-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const runRoot = path.join(temp, "run");
  const cacheRoot = path.join(temp, "cache");

  const env = isolatedEnv("off", runRoot, cacheRoot);
  assert.deepEqual(env, {});
  assert.equal(existsSync(runRoot), false);
});

test("isolatedEnv install mode sets install vars, prepends PATH in order, and creates dirs", (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-install-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const runRoot = path.join(temp, "run");
  const cacheRoot = path.join(temp, "cache");

  const env = isolatedEnv("install", runRoot, cacheRoot);

  assert.equal(env.GOBIN, path.join(runRoot, "go", "bin"));
  assert.equal(env.npm_config_prefix, path.join(runRoot, "npm"));
  assert.equal(env.BUN_INSTALL, path.join(runRoot, "bun"));
  assert.equal(env.PNPM_HOME, path.join(runRoot, "pnpm"));
  assert.equal(env.CARGO_INSTALL_ROOT, path.join(runRoot, "cargo-install"));
  assert.equal(env.PYTHONUSERBASE, path.join(runRoot, "python-user"));
  assert.equal(env.CHOKIDAR_USEPOLLING, "1");
  assert.equal(env.WATCHPACK_POLLING, "true");

  assert.equal(env.GOPATH, undefined);
  assert.equal(env.GOMODCACHE, undefined);
  assert.equal(env.PIP_USER, undefined);
  assert.equal(env.HOME, undefined);
  for (const key of Object.keys(env)) {
    assert.equal(key.startsWith("XDG_"), false, `unexpected XDG var: ${key}`);
  }

  const expectedBins = [
    path.join(runRoot, "go", "bin"),
    path.join(runRoot, "npm", "bin"),
    path.join(runRoot, "bun", "bin"),
    path.join(runRoot, "pnpm"),
    path.join(runRoot, "cargo-install", "bin"),
    path.join(runRoot, "python-user", "bin"),
  ];
  const pathParts = env.PATH.split(path.delimiter);
  assert.deepEqual(pathParts.slice(0, expectedBins.length), expectedBins);
  if (process.env.PATH) {
    assert.equal(
      pathParts.slice(expectedBins.length).join(path.delimiter),
      process.env.PATH,
    );
  }

  for (const dir of [
    env.GOBIN,
    env.npm_config_prefix,
    env.BUN_INSTALL,
    env.PNPM_HOME,
    env.CARGO_INSTALL_ROOT,
    env.PYTHONUSERBASE,
    ...expectedBins,
  ]) {
    assert.equal(statSync(dir).isDirectory(), true, `missing dir: ${dir}`);
  }
});

test("isolatedEnv full mode includes install vars plus all cache directories", (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-full-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const runRoot = path.join(temp, "run");
  const cacheRoot = path.join(temp, "cache");

  const env = isolatedEnv("full", runRoot, cacheRoot);

  assert.equal(env.GOBIN, path.join(runRoot, "go", "bin"));
  assert.equal(env.npm_config_prefix, path.join(runRoot, "npm"));
  assert.equal(env.BUN_INSTALL, path.join(runRoot, "bun"));
  assert.equal(env.PNPM_HOME, path.join(runRoot, "pnpm"));
  assert.equal(env.CARGO_INSTALL_ROOT, path.join(runRoot, "cargo-install"));
  assert.equal(env.PYTHONUSERBASE, path.join(runRoot, "python-user"));
  assert.equal(env.CHOKIDAR_USEPOLLING, "1");
  assert.equal(env.WATCHPACK_POLLING, "true");

  assert.equal(env.GOPATH, path.join(runRoot, "go"));
  assert.equal(env.CARGO_HOME, path.join(runRoot, "cargo-home"));
  assert.equal(env.GOMODCACHE, path.join(cacheRoot, "go-mod"));
  assert.equal(env.GOCACHE, path.join(cacheRoot, "go-build"));
  assert.equal(env.npm_config_cache, path.join(cacheRoot, "npm"));
  assert.equal(env.npm_config_store_dir, path.join(cacheRoot, "pnpm-store"));
  assert.equal(env.BUN_INSTALL_CACHE_DIR, path.join(cacheRoot, "bun"));
  assert.equal(env.PIP_CACHE_DIR, path.join(cacheRoot, "pip"));
  assert.equal(env.UV_CACHE_DIR, path.join(cacheRoot, "uv"));

  assert.equal(env.PIP_USER, undefined);
  assert.equal(env.HOME, undefined);
  for (const key of Object.keys(env)) {
    assert.equal(key.startsWith("XDG_"), false, `unexpected XDG var: ${key}`);
  }

  for (const dir of [
    env.GOPATH,
    env.GOMODCACHE,
    env.GOCACHE,
    env.npm_config_cache,
    env.npm_config_store_dir,
    env.BUN_INSTALL_CACHE_DIR,
    env.CARGO_HOME,
    env.PIP_CACHE_DIR,
    env.UV_CACHE_DIR,
  ]) {
    assert.equal(statSync(dir).isDirectory(), true, `missing dir: ${dir}`);
  }
});

test("removeIsolatedEnv removes read-only chmod 0555 directories and ignores missing root", async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-rm-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const runRoot = path.join(temp, "run");
  const cacheRoot = path.join(temp, "cache");

  isolatedEnv("full", runRoot, cacheRoot);
  const modDir = path.join(
    runRoot,
    "go",
    "pkg",
    "mod",
    "example.com",
    "pkg@v1.0.0",
  );
  mkdirSync(modDir, { recursive: true });
  const modFile = path.join(modDir, "go.mod");
  writeFileSync(modFile, "module example.com/pkg\n");
  chmodSync(modFile, 0o444);
  chmodSync(modDir, 0o555);
  chmodSync(path.dirname(modDir), 0o555);

  await removeIsolatedEnv(runRoot);
  assert.equal(existsSync(runRoot), false);

  await removeIsolatedEnv(path.join(temp, "does-not-exist"));
});

test("pruneEnvRoots removes subdirectories older than maxAgeMs including read-only dirs", async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-prune-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const envRoot = path.join(temp, "env");
  const cacheRoot = path.join(temp, "cache");
  const oldRoot = path.join(envRoot, "old-conv");
  const freshRoot = path.join(envRoot, "fresh-conv");

  isolatedEnv("full", oldRoot, cacheRoot);
  isolatedEnv("full", freshRoot, cacheRoot);
  const roDir = path.join(oldRoot, "go", "pkg", "mod", "ro");
  mkdirSync(roDir, { recursive: true });
  chmodSync(roDir, 0o555);

  const past = new Date(Date.now() - 48 * 3600_000);
  utimesSync(oldRoot, past, past);

  await pruneEnvRoots(envRoot, { maxAgeMs: 24 * 3600_000 });
  assert.equal(existsSync(oldRoot), false);
  assert.equal(existsSync(freshRoot), true);

  await pruneEnvRoots(path.join(temp, "missing-env-root"));
});

test("isolatedEnv full mode shares cacheRoot across runRoots while keeping install targets, GOPATH, and CARGO_HOME per-conversation", (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-shared-cache-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const runRoot1 = path.join(temp, "env", "conv-1");
  const runRoot2 = path.join(temp, "env", "conv-2");
  const cacheRoot = path.join(temp, "cache");

  const env1 = isolatedEnv("full", runRoot1, cacheRoot);
  const env2 = isolatedEnv("full", runRoot2, cacheRoot);

  const expectedShared = {
    GOCACHE: path.join(cacheRoot, "go-build"),
    GOMODCACHE: path.join(cacheRoot, "go-mod"),
    npm_config_cache: path.join(cacheRoot, "npm"),
    npm_config_store_dir: path.join(cacheRoot, "pnpm-store"),
    BUN_INSTALL_CACHE_DIR: path.join(cacheRoot, "bun"),
    PIP_CACHE_DIR: path.join(cacheRoot, "pip"),
    UV_CACHE_DIR: path.join(cacheRoot, "uv"),
  };
  for (const [key, dir] of Object.entries(expectedShared)) {
    assert.equal(env1[key], dir, `${key} in env1`);
    assert.equal(env2[key], dir, `${key} in env2`);
    assert.equal(
      statSync(dir).isDirectory(),
      true,
      `missing shared dir: ${dir}`,
    );
  }

  for (const key of [
    "GOPATH",
    "GOBIN",
    "npm_config_prefix",
    "BUN_INSTALL",
    "PNPM_HOME",
    "CARGO_INSTALL_ROOT",
    "PYTHONUSERBASE",
    "CARGO_HOME",
  ]) {
    assert.notEqual(
      env1[key],
      env2[key],
      `${key} must remain per-conversation`,
    );
    assert.equal(
      env1[key].startsWith(runRoot1),
      true,
      `${key} in env1 must live under runRoot1`,
    );
    assert.equal(
      env2[key].startsWith(runRoot2),
      true,
      `${key} in env2 must live under runRoot2`,
    );
  }
});

test("pruneEnvRoots applies separate TTLs for conversations and pending dirs, sweeps .trash-*, and preserves .other", async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-gc-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const envRoot = path.join(temp, "env");
  const cacheRoot = path.join(temp, "cache");

  const staleConv = path.join(envRoot, "stale-conv");
  const freshConv = path.join(envRoot, "fresh-conv");
  const oldPending = path.join(envRoot, "pending-old");
  const recentPending = path.join(envRoot, "pending-recent");
  const trashLeftover = path.join(envRoot, ".trash-x");
  const dotOther = path.join(envRoot, ".other");

  isolatedEnv("install", staleConv, cacheRoot);
  const roModDir = path.join(
    staleConv,
    "go",
    "pkg",
    "mod",
    "example.com",
    "pkg@v1.0.0",
  );
  mkdirSync(roModDir, { recursive: true });
  const roFile = path.join(roModDir, "go.mod");
  writeFileSync(roFile, "module example.com/pkg\n");
  chmodSync(roFile, 0o444);
  chmodSync(roModDir, 0o555);
  chmodSync(path.dirname(roModDir), 0o555);

  mkdirSync(freshConv, { recursive: true });
  mkdirSync(oldPending, { recursive: true });
  mkdirSync(recentPending, { recursive: true });
  mkdirSync(path.join(trashLeftover, "sub"), { recursive: true });
  mkdirSync(dotOther, { recursive: true });

  const now = Date.now();
  const h25Ago = new Date(now - 25 * 3600_000);
  const h2Ago = new Date(now - 2 * 3600_000);
  const m30Ago = new Date(now - 30 * 60_000);
  const h1Ago = new Date(now - 3600_000);
  const h48Ago = new Date(now - 48 * 3600_000);

  utimesSync(staleConv, h25Ago, h25Ago);
  utimesSync(oldPending, h2Ago, h2Ago);
  utimesSync(recentPending, m30Ago, m30Ago);
  utimesSync(freshConv, h1Ago, h1Ago);
  utimesSync(dotOther, h48Ago, h48Ago);

  await pruneEnvRoots(envRoot, {
    maxAgeMs: 24 * 3600_000,
    pendingMaxAgeMs: 3600_000,
  });

  assert.equal(
    existsSync(staleConv),
    false,
    "stale conversation must be removed",
  );
  assert.equal(existsSync(oldPending), false, "2h pending dir must be removed");
  assert.equal(existsSync(recentPending), true, "30m pending dir must be kept");
  assert.equal(existsSync(freshConv), true, "fresh conversation must be kept");
  assert.equal(existsSync(trashLeftover), false, ".trash-x must be removed");
  assert.equal(existsSync(dotOther), true, ".other must be left alone");
});

test("resolveSandboxTempBase creates 0700 per-user dirs and rejects symlinks, files, and wrong uid", (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-sbx-base-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const tmpRoot = path.join(temp, "tmp-good");
  mkdirSync(tmpRoot, { recursive: true });

  const paths = resolveSandboxTempBase(tmpRoot);
  assert.equal(paths.base, sandboxTempBasePath(tmpRoot));
  assert.equal(paths.envRoot, path.join(paths.base, "env"));
  assert.equal(paths.cacheRoot, path.join(paths.base, "cache"));
  assert.equal(statSync(paths.base).isDirectory(), true);
  assert.equal(statSync(paths.envRoot).isDirectory(), true);
  assert.equal(statSync(paths.cacheRoot).isDirectory(), true);

  if (typeof process.getuid === "function") {
    assert.equal(statSync(paths.base).mode & 0o777, 0o700);
    assert.equal(statSync(paths.envRoot).mode & 0o777, 0o700);
    assert.equal(statSync(paths.cacheRoot).mode & 0o777, 0o700);

    // Loose permissions on an owned dir get tightened back to 0700
    chmodSync(paths.base, 0o755);
    resolveSandboxTempBase(tmpRoot);
    assert.equal(statSync(paths.base).mode & 0o777, 0o700);
  }

  // Symlink at base must fail closed
  const tmpSymlink = path.join(temp, "tmp-symlink");
  const decoy = path.join(temp, "decoy");
  mkdirSync(tmpSymlink, { recursive: true });
  mkdirSync(decoy, { recursive: true });
  symlinkSync(decoy, sandboxTempBasePath(tmpSymlink), "dir");
  assert.throws(
    () => resolveSandboxTempBase(tmpSymlink),
    /not a regular directory/i,
  );

  // Regular file at base must fail closed
  const tmpFile = path.join(temp, "tmp-file");
  mkdirSync(tmpFile, { recursive: true });
  writeFileSync(sandboxTempBasePath(tmpFile), "not a dir");
  assert.throws(
    () => resolveSandboxTempBase(tmpFile),
    /not a regular directory/i,
  );

  // Symlink at env subdir must fail closed
  const tmpEnvLink = path.join(temp, "tmp-env-link");
  mkdirSync(sandboxTempBasePath(tmpEnvLink), { recursive: true, mode: 0o700 });
  symlinkSync(decoy, path.join(sandboxTempBasePath(tmpEnvLink), "env"), "dir");
  assert.throws(
    () => resolveSandboxTempBase(tmpEnvLink),
    /not a regular directory/i,
  );

  // Mismatched uid must fail closed on POSIX
  if (typeof process.getuid === "function") {
    const actualUid = process.getuid();
    const tmpUid = path.join(temp, "tmp-uid");
    mkdirSync(sandboxTempBasePath(tmpUid), { recursive: true, mode: 0o700 });
    t.mock.method(process, "getuid", () => actualUid + 1);
    // Point base path to the directory created under actualUid (whose uid !== actualUid + 1)
    mkdirSync(path.join(tmpUid, `agy-orch-${actualUid + 1}`), {
      recursive: true,
      mode: 0o700,
    });
    assert.throws(() => resolveSandboxTempBase(tmpUid), /owned by uid/i);
  }
});

test("sandboxSafeRoots keeps tmpdir/workspace roots and redirects outside or symlink-escaping roots", (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-sbx-roots-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const fakeTmp = path.join(temp, "fake-tmp");
  const fakeWorkspace = path.join(temp, "fake-workspace");
  const outsideState = path.join(temp, "outside-state");
  const prefixCollisionTmp = path.join(temp, "fake-tmp-other");
  mkdirSync(fakeTmp, { recursive: true });
  mkdirSync(fakeWorkspace, { recursive: true });
  mkdirSync(outsideState, { recursive: true });
  mkdirSync(prefixCollisionTmp, { recursive: true });

  // Inside tmpRoot -> preserved
  const inTmp = sandboxSafeRoots(
    path.join(fakeTmp, "env"),
    path.join(fakeTmp, "cache"),
    fakeWorkspace,
    fakeTmp,
  );
  assert.equal(inTmp.redirected, false);
  assert.equal(inTmp.envRoot, path.join(fakeTmp, "env"));
  assert.equal(inTmp.cacheRoot, path.join(fakeTmp, "cache"));

  // Inside workspace -> preserved
  const inWs = sandboxSafeRoots(
    path.join(fakeWorkspace, ".agy-env"),
    path.join(fakeWorkspace, ".agy-cache"),
    fakeWorkspace,
    fakeTmp,
  );
  assert.equal(inWs.redirected, false);

  // Outside both -> redirected to secure per-user sandbox temp base
  const outside = sandboxSafeRoots(
    path.join(outsideState, "env"),
    path.join(outsideState, "cache"),
    fakeWorkspace,
    fakeTmp,
  );
  assert.equal(outside.redirected, true);
  assert.equal(outside.envRoot, path.join(sandboxTempBasePath(fakeTmp), "env"));
  assert.equal(
    outside.cacheRoot,
    path.join(sandboxTempBasePath(fakeTmp), "cache"),
  );

  // Sibling prefix collision (fake-tmp-other) is NOT inside fake-tmp -> redirected
  const collision = sandboxSafeRoots(
    path.join(prefixCollisionTmp, "env"),
    path.join(fakeTmp, "cache"),
    fakeWorkspace,
    fakeTmp,
  );
  assert.equal(collision.redirected, true);
  assert.equal(
    collision.envRoot,
    path.join(sandboxTempBasePath(fakeTmp), "env"),
  );
  assert.equal(collision.cacheRoot, path.join(fakeTmp, "cache"));

  // Symlink inside tmpRoot escaping outside -> redirected
  const escapingLink = path.join(fakeTmp, "escape");
  symlinkSync(outsideState, escapingLink, "dir");
  const escaped = sandboxSafeRoots(
    path.join(escapingLink, "env"),
    path.join(fakeTmp, "cache"),
    fakeWorkspace,
    fakeTmp,
  );
  assert.equal(escaped.redirected, true);
  assert.equal(escaped.envRoot, path.join(sandboxTempBasePath(fakeTmp), "env"));
});

test("pruneSandboxEnvRoot skips missing dirs without creating them, prunes stale entries, and refuses symlinks", async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-sbx-prune-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const emptyTmp = path.join(temp, "empty-tmp");
  mkdirSync(emptyTmp, { recursive: true });
  await pruneSandboxEnvRoot({ maxAgeMs: 3600_000 }, emptyTmp);
  assert.equal(existsSync(sandboxTempBasePath(emptyTmp)), false);

  const activeTmp = path.join(temp, "active-tmp");
  mkdirSync(activeTmp, { recursive: true });
  const { envRoot } = resolveSandboxTempBase(activeTmp);
  const stale = path.join(envRoot, "stale-sbx-conv");
  const fresh = path.join(envRoot, "fresh-sbx-conv");
  mkdirSync(stale, { recursive: true });
  mkdirSync(fresh, { recursive: true });
  const old = new Date(Date.now() - 48 * 3600_000);
  utimesSync(stale, old, old);

  await pruneSandboxEnvRoot({ maxAgeMs: 24 * 3600_000 }, activeTmp);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);

  // Symlink tampering must throw without touching target
  const linkTmp = path.join(temp, "link-tmp");
  const victim = path.join(temp, "victim");
  const victimChild = path.join(victim, "env", "keep-me");
  mkdirSync(linkTmp, { recursive: true });
  mkdirSync(victimChild, { recursive: true });
  utimesSync(victimChild, old, old);
  symlinkSync(victim, sandboxTempBasePath(linkTmp), "dir");

  await assert.rejects(
    () => pruneSandboxEnvRoot({ maxAgeMs: 24 * 3600_000 }, linkTmp),
    /not a regular directory/i,
  );
  assert.equal(existsSync(victimChild), true);
});

test("isolatedEnv full mode seeds the isolated module cache from the host's download cache", (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "agy-iso-goproxy-"));
  const saved = {
    GOMODCACHE: process.env.GOMODCACHE,
    GOPROXY: process.env.GOPROXY,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(temp, { recursive: true, force: true });
  });
  const hostModCache = path.join(temp, "host-mod");
  mkdirSync(path.join(hostModCache, "cache", "download"), { recursive: true });
  process.env.GOMODCACHE = hostModCache;
  process.env.GOPROXY = "https://proxy.example,direct";

  const env = isolatedEnv(
    "full",
    path.join(temp, "env", "c1"),
    path.join(temp, "cache"),
  );
  assert.equal(
    env.GOPROXY,
    `${pathToFileURL(path.join(hostModCache, "cache", "download")).href},https://proxy.example,direct`,
  );
  assert.equal(env.GOMODCACHE, path.join(temp, "cache", "go-mod"));

  process.env.GOMODCACHE = path.join(temp, "absent");
  const bare = isolatedEnv(
    "full",
    path.join(temp, "env", "c2"),
    path.join(temp, "cache"),
  );
  assert.equal(bare.GOPROXY, undefined);
});
