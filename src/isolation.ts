import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import { chmod, lstat, readdir, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type IsolationMode = "full" | "install" | "off";

export interface PruneEnvOptions {
  maxAgeMs?: number;
  pendingMaxAgeMs?: number;
}

export interface SandboxTempPaths {
  base: string;
  envRoot: string;
  cacheRoot: string;
}

export interface SandboxSafeRootsResult {
  envRoot: string;
  cacheRoot: string;
  redirected: boolean;
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function isWithinDir(candidate: string, base: string): boolean {
  const rel = path.relative(path.resolve(base), path.resolve(candidate));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function resolveCanonical(target: string): string {
  const resolved = path.resolve(target);
  const missingSegments: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = realpathSync(current);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments.reverse())
        : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

function ensureSecureDir(dir: string, uid: number | undefined): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Sandbox temp path is not a regular directory: ${dir}`);
  }
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(
      `Sandbox temp directory ${dir} is owned by uid ${st.uid}, expected ${uid}`,
    );
  }
  if (uid !== undefined && (st.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700);
  }
}

export function sandboxTempBasePath(tmpRoot: string = os.tmpdir()): string {
  const uid = currentUid();
  return path.join(path.resolve(tmpRoot), `agy-orch-${uid ?? "user"}`);
}

export function resolveSandboxTempBase(
  tmpRoot: string = os.tmpdir(),
): SandboxTempPaths {
  const uid = currentUid();
  const base = sandboxTempBasePath(tmpRoot);
  ensureSecureDir(base, uid);
  const envRoot = path.join(base, "env");
  const cacheRoot = path.join(base, "cache");
  ensureSecureDir(envRoot, uid);
  ensureSecureDir(cacheRoot, uid);
  return { base, envRoot, cacheRoot };
}

export function sandboxSafeRoots(
  envRoot: string,
  cacheRoot: string,
  workspace?: string,
  tmpRoot: string = os.tmpdir(),
): SandboxSafeRootsResult {
  const allowedBases = [resolveCanonical(tmpRoot)];
  if (workspace) {
    allowedBases.push(resolveCanonical(workspace));
  }
  const isSafe = (dir: string): boolean => {
    const canonical = resolveCanonical(dir);
    return allowedBases.some((base) => isWithinDir(canonical, base));
  };

  const envSafe = isSafe(envRoot);
  const cacheSafe = isSafe(cacheRoot);
  if (envSafe && cacheSafe) {
    return { envRoot, cacheRoot, redirected: false };
  }

  const fallback = resolveSandboxTempBase(tmpRoot);
  return {
    envRoot: envSafe ? envRoot : fallback.envRoot,
    cacheRoot: cacheSafe ? cacheRoot : fallback.cacheRoot,
    redirected: true,
  };
}

export async function pruneSandboxEnvRoot(
  options: PruneEnvOptions = {},
  tmpRoot: string = os.tmpdir(),
): Promise<void> {
  const uid = currentUid();
  const base = sandboxTempBasePath(tmpRoot);
  let baseStat;
  try {
    baseStat = await lstat(base);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error(`Sandbox temp path is not a regular directory: ${base}`);
  }
  if (uid !== undefined && baseStat.uid !== uid) {
    throw new Error(
      `Sandbox temp directory ${base} is owned by uid ${baseStat.uid}, expected ${uid}`,
    );
  }

  const envRoot = path.join(base, "env");
  let envStat;
  try {
    envStat = await lstat(envRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (envStat.isSymbolicLink() || !envStat.isDirectory()) {
    throw new Error(`Sandbox temp path is not a regular directory: ${envRoot}`);
  }
  if (uid !== undefined && envStat.uid !== uid) {
    throw new Error(
      `Sandbox temp directory ${envRoot} is owned by uid ${envStat.uid}, expected ${uid}`,
    );
  }

  await pruneEnvRoots(envRoot, options);
}

/** The host's module download cache, readable as a `file://` GOPROXY. */
function hostGoModDownloadDir(): string | undefined {
  const gopath =
    (process.env.GOPATH ?? "").split(path.delimiter)[0] ||
    path.join(os.homedir(), "go");
  const modCache = process.env.GOMODCACHE || path.join(gopath, "pkg", "mod");
  const download = path.join(modCache, "cache", "download");
  return existsSync(download) ? download : undefined;
}

export function isolatedEnv(
  mode: IsolationMode,
  runRoot: string,
  cacheRoot: string,
): Record<string, string> {
  if (mode === "off") return {};

  const goBin = path.join(runRoot, "go", "bin");
  const npmPrefix = path.join(runRoot, "npm");
  const bunInstall = path.join(runRoot, "bun");
  const pnpmHome = path.join(runRoot, "pnpm");
  const cargoInstall = path.join(runRoot, "cargo-install");
  const pythonUser = path.join(runRoot, "python-user");

  const binDirs = [
    goBin,
    path.join(npmPrefix, "bin"),
    path.join(bunInstall, "bin"),
    pnpmHome,
    path.join(cargoInstall, "bin"),
    path.join(pythonUser, "bin"),
  ];

  const dirsToCreate = [
    npmPrefix,
    bunInstall,
    cargoInstall,
    pythonUser,
    ...binDirs,
  ];

  const env: Record<string, string> = {
    GOBIN: goBin,
    npm_config_prefix: npmPrefix,
    BUN_INSTALL: bunInstall,
    PNPM_HOME: pnpmHome,
    CARGO_INSTALL_ROOT: cargoInstall,
    PYTHONUSERBASE: pythonUser,
    CHOKIDAR_USEPOLLING: "1",
    WATCHPACK_POLLING: "true",
    PATH: process.env.PATH
      ? [...binDirs, process.env.PATH].join(path.delimiter)
      : binDirs.join(path.delimiter),
  };

  if (mode === "full") {
    const goPath = path.join(runRoot, "go");
    const cargoHome = path.join(runRoot, "cargo-home");
    const goCache = path.join(cacheRoot, "go-build");
    const goModCache = path.join(cacheRoot, "go-mod");
    const npmCache = path.join(cacheRoot, "npm");
    const pnpmStore = path.join(cacheRoot, "pnpm-store");
    const bunCache = path.join(cacheRoot, "bun");
    const pipCache = path.join(cacheRoot, "pip");
    const uvCache = path.join(cacheRoot, "uv");

    env.GOPATH = goPath;
    env.CARGO_HOME = cargoHome;
    env.GOMODCACHE = goModCache;
    env.GOCACHE = goCache;
    // Sandboxed workers have no network: fill the isolated module cache from
    // the host's download cache (read-only) before falling back to the proxy.
    const hostDownload = hostGoModDownloadDir();
    if (
      hostDownload &&
      path.resolve(hostDownload) !==
        path.resolve(goModCache, "cache", "download")
    ) {
      env.GOPROXY = [
        pathToFileURL(hostDownload).href,
        process.env.GOPROXY || "https://proxy.golang.org,direct",
      ].join(",");
    }
    env.npm_config_cache = npmCache;
    env.npm_config_store_dir = pnpmStore;
    env.BUN_INSTALL_CACHE_DIR = bunCache;
    env.PIP_CACHE_DIR = pipCache;
    env.UV_CACHE_DIR = uvCache;

    dirsToCreate.push(
      goPath,
      cargoHome,
      goModCache,
      goCache,
      npmCache,
      pnpmStore,
      bunCache,
      pipCache,
      uvCache,
    );
  }

  for (const dir of dirsToCreate) {
    mkdirSync(dir, { recursive: true });
  }

  return env;
}

async function makeWritableRecursive(dir: string): Promise<void> {
  let st;
  try {
    st = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  await chmod(dir, (st.mode & 0o777) | 0o700);
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await makeWritableRecursive(full);
    }
  }
}

export async function removeIsolatedEnv(runRoot: string): Promise<void> {
  await makeWritableRecursive(runRoot);
  await rm(runRoot, { recursive: true, force: true });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function pruneEnvRoots(
  envRoot: string,
  options: PruneEnvOptions = {},
): Promise<void> {
  const maxAgeMs = options.maxAgeMs ?? 24 * 3600_000;
  const pendingMaxAgeMs = options.pendingMaxAgeMs ?? 3600_000;

  let entries;
  try {
    entries = await readdir(envRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const full = path.join(envRoot, entry.name);
    try {
      if (entry.name.startsWith(".")) {
        if (entry.name.startsWith(".trash-")) {
          await removeIsolatedEnv(full);
        }
        continue;
      }

      const acpMatch = /^acp-(\d+)-/.exec(entry.name);
      if (acpMatch?.[1] && isPidAlive(Number.parseInt(acpMatch[1], 10))) {
        continue;
      }

      let st;
      try {
        st = await lstat(full);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;

      const limitMs = entry.name.startsWith("pending-")
        ? pendingMaxAgeMs
        : maxAgeMs;
      if (now - st.mtimeMs > limitMs) {
        const trashPath = path.join(
          envRoot,
          `.trash-${entry.name}-${randomUUID()}`,
        );
        try {
          await rename(full, trashPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        await removeIsolatedEnv(trashPath);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `agy-orch-mcp: pruneEnvRoots failed for ${entry.name}: ${message}\n`,
      );
    }
  }
}
