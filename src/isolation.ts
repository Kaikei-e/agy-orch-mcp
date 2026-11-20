import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { chmod, lstat, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

export type IsolationMode = "full" | "install" | "off";

export interface PruneEnvOptions {
  maxAgeMs?: number;
  pendingMaxAgeMs?: number;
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
