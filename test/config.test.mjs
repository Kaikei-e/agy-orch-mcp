import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../dist/config.js";

test("loadConfig provides safe defaults with batch disabled and all tool surfaces", () => {
  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
  });

  assert.equal(config.enableBatch, false);
  assert.equal(config.enableFetch, false);
  assert.equal(config.toolSurface, "all");
  assert.equal(config.defaultModel, "gemini-4-neon-high");
  assert.equal(config.subagentModel, "gemini-4-hydrogen-high");
  assert.equal(config.fastModel, "gemini-4-hydrogen-high");
  assert.equal(config.reasoningModel, "gemini-4-neon-xhigh");
  assert.equal(config.transport, "cli");
  assert.equal(config.acpIdleTimeoutSec, 300);
  assert.equal(config.stateHome, path.join(os.homedir(), ".local", "state"));
  assert.equal(config.storageDir, undefined);
  assert.equal(config.allowFullAutonomy, false);
  assert.equal(config.maxConcurrent, 8);
  assert.equal(config.limits.maxParallelism, 8);
});

test("loadConfig respects AGY_MCP_ENABLE_BATCH=true while maintaining legacy compatibility", () => {
  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_ENABLE_BATCH: "true",
  });

  assert.equal(config.enableBatch, true);
  assert.equal(config.toolSurface, "all");
});

test("loadConfig supports AGY_MCP_TOOL_SURFACE=batch for minimal batch/fetch surface", () => {
  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_TOOL_SURFACE: "batch",
  });

  assert.equal(config.toolSurface, "batch");
  assert.equal(config.enableBatch, true);
  assert.equal(config.enableFetch, true);
});

test("loadConfig supports AGY_MCP_TOOL_PROFILE=batch alias", () => {
  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_TOOL_PROFILE: "batch",
  });

  assert.equal(config.toolSurface, "batch");
  assert.equal(config.enableBatch, true);
  assert.equal(config.enableFetch, true);
});

test("loadConfig rejects invalid AGY_MCP_TOOL_SURFACE", () => {
  assert.throws(() => {
    loadConfig({
      AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
      AGY_MCP_TOOL_SURFACE: "unsupported",
    });
  }, /AGY_MCP_TOOL_SURFACE must be 'all', 'compat', or 'batch'/);
});

test("loadConfig validates and populates subagentModel, fastModel, and reasoningModel tiers", () => {
  const inheritedFast = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_SUBAGENT_MODEL: "gemini-3.8-flash-medium",
  });
  assert.equal(inheritedFast.subagentModel, "gemini-3.8-flash-medium");
  assert.equal(inheritedFast.fastModel, "gemini-3.8-flash-medium");

  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_SUBAGENT_MODEL: "gemini-4-hydrogen-medium",
    AGY_MCP_FAST_MODEL: "gemini-2.5-flash",
    AGY_MCP_REASONING_MODEL: "gemini-2.5-pro",
  });

  assert.equal(config.subagentModel, "gemini-4-hydrogen-medium");
  assert.equal(config.fastModel, "gemini-2.5-flash");
  assert.equal(config.reasoningModel, "gemini-2.5-pro");
});

test("loadConfig rejects invalid model slug for subagent and tier models", () => {
  assert.throws(() => {
    loadConfig({
      AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
      AGY_MCP_SUBAGENT_MODEL: "-invalid-subagent-slug",
    });
  }, /must not contain whitespace, NUL, or start with a dash/);

  assert.throws(() => {
    loadConfig({
      AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
      AGY_MCP_SUBAGENT_MODEL: "",
    });
  }, /AGY_MCP_SUBAGENT_MODEL must be between 1 and 200 characters/);

  assert.throws(() => {
    loadConfig({
      AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
      AGY_MCP_FAST_MODEL: "-invalid-flag-slug",
    });
  }, /must not contain whitespace, NUL, or start with a dash/);

  assert.throws(() => {
    loadConfig({
      AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
      AGY_MCP_REASONING_MODEL: "has spaces model",
    });
  }, /must not contain whitespace, NUL, or start with a dash/);
});

test("loadConfig composes limits.maxParallelism with maxConcurrent", () => {
  const config = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_MAX_CONCURRENT: "2",
  });

  assert.equal(config.maxConcurrent, 2);
  assert.equal(config.limits.maxParallelism, 2);
});

test("loadConfig strictly validates AGY_MCP_ENABLE_BATCH and AGY_MCP_ENABLE_FETCH booleans", () => {
  assert.throws(() => {
    loadConfig({
      AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
      AGY_MCP_ENABLE_BATCH: "yes",
    });
  }, /AGY_MCP_ENABLE_BATCH must be true or false/);

  assert.throws(() => {
    loadConfig({
      AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
      AGY_MCP_ENABLE_FETCH: "1",
    });
  }, /AGY_MCP_ENABLE_FETCH must be true or false/);
});

test("loadConfig rejects contradictory flags that would publish neither tool in batch surface", () => {
  assert.throws(() => {
    loadConfig({
      AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
      AGY_MCP_TOOL_SURFACE: "batch",
      AGY_MCP_ENABLE_BATCH: "false",
      AGY_MCP_ENABLE_FETCH: "false",
    });
  }, /Contradictory configuration.*publish neither tool/);
});

test("loadConfig parses guard, envIsolation, tasks, and envRoot with defaults and strict validation", () => {
  const defaults = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
  });
  assert.equal(defaults.guard, true);
  assert.equal(defaults.envIsolation, "full");
  assert.equal(defaults.tasks, true);
  assert.equal(
    defaults.envRoot,
    path.join(os.homedir(), ".local", "state", "agy-orch", "env"),
  );

  const xdg = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    XDG_STATE_HOME: "/tmp/custom-xdg-state",
    AGY_MCP_GUARD: "off",
    AGY_MCP_ENV_ISOLATION: "install",
    AGY_MCP_TASKS: "off",
  });
  assert.equal(xdg.guard, false);
  assert.equal(xdg.envIsolation, "install");
  assert.equal(xdg.tasks, false);
  assert.equal(
    xdg.envRoot,
    path.join("/tmp/custom-xdg-state", "agy-orch", "env"),
  );

  const customRoot = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_GUARD: "on",
    AGY_MCP_ENV_ISOLATION: "off",
    AGY_MCP_TASKS: "auto",
    AGY_MCP_ENV_ROOT: "/tmp/custom-env-root",
  });
  assert.equal(customRoot.guard, true);
  assert.equal(customRoot.envIsolation, "off");
  assert.equal(customRoot.tasks, true);
  assert.equal(customRoot.envRoot, path.resolve("/tmp/custom-env-root"));

  assert.throws(
    () =>
      loadConfig({
        AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
        AGY_MCP_GUARD: "true",
      }),
    /AGY_MCP_GUARD/,
  );
  assert.throws(
    () =>
      loadConfig({
        AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
        AGY_MCP_ENV_ISOLATION: "sandbox",
      }),
    /AGY_MCP_ENV_ISOLATION/,
  );
  assert.throws(
    () =>
      loadConfig({
        AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
        AGY_MCP_TASKS: "on",
      }),
    /AGY_MCP_TASKS/,
  );
  assert.throws(
    () =>
      loadConfig({
        AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
        AGY_MCP_ENV_ROOT: "   ",
      }),
    /AGY_MCP_ENV_ROOT/,
  );
});

test("loadConfig parses cacheRoot and envTtlHours with defaults and strict validation", () => {
  const defaults = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
  });
  assert.equal(
    defaults.cacheRoot,
    path.join(os.homedir(), ".local", "state", "agy-orch", "cache"),
  );
  assert.equal(defaults.envTtlHours, 24);

  const xdg = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    XDG_STATE_HOME: "/tmp/custom-xdg-state",
  });
  assert.equal(
    xdg.cacheRoot,
    path.join("/tmp/custom-xdg-state", "agy-orch", "cache"),
  );

  const derivedFromEnvRoot = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_ENV_ROOT: "/tmp/isolated-test/env",
  });
  assert.equal(
    derivedFromEnvRoot.cacheRoot,
    path.resolve("/tmp/isolated-test/cache"),
  );

  const customCache = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_ENV_ROOT: "/tmp/isolated-test/env",
    AGY_MCP_CACHE_ROOT: "/tmp/explicit-cache-root",
    AGY_MCP_ENV_TTL_HOURS: "1",
  });
  assert.equal(customCache.cacheRoot, path.resolve("/tmp/explicit-cache-root"));
  assert.equal(customCache.envTtlHours, 1);

  assert.equal(
    loadConfig({
      AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
      AGY_MCP_ENV_TTL_HOURS: "720",
    }).envTtlHours,
    720,
  );

  for (const blank of ["", "   ", "bad\0path"]) {
    assert.throws(
      () =>
        loadConfig({
          AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
          AGY_MCP_CACHE_ROOT: blank,
        }),
      /AGY_MCP_CACHE_ROOT/,
    );
  }

  for (const badTtl of ["", "0", "-1", "1.5", "721", "NaN", " 24"]) {
    assert.throws(
      () =>
        loadConfig({
          AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
          AGY_MCP_ENV_TTL_HOURS: badTtl,
        }),
      /AGY_MCP_ENV_TTL_HOURS must be an integer between 1 and 720/,
    );
  }
});

test("loadConfig rejects AGY_MCP_CACHE_ROOT equal to or inside AGY_MCP_ENV_ROOT", () => {
  assert.throws(
    () =>
      loadConfig({
        AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
        AGY_MCP_ENV_ROOT: "/tmp/test-env",
        AGY_MCP_CACHE_ROOT: "/tmp/test-env",
      }),
    /AGY_MCP_CACHE_ROOT/,
  );

  assert.throws(
    () =>
      loadConfig({
        AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
        AGY_MCP_ENV_ROOT: "/tmp/test-env",
        AGY_MCP_CACHE_ROOT: "/tmp/test-env/cache",
      }),
    /AGY_MCP_CACHE_ROOT/,
  );

  assert.throws(
    () =>
      loadConfig({
        AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
        AGY_MCP_ENV_ROOT: "/tmp/test-env",
        AGY_MCP_CACHE_ROOT: "/tmp/test-env/nested/cache",
      }),
    /AGY_MCP_CACHE_ROOT/,
  );

  const sibling = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_ENV_ROOT: "/tmp/test-env",
    AGY_MCP_CACHE_ROOT: "/tmp/test-env-cache",
  });
  assert.equal(sibling.cacheRoot, path.resolve("/tmp/test-env-cache"));

  const dotDotSibling = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_ENV_ROOT: "/tmp/test-env/sub",
    AGY_MCP_CACHE_ROOT: "/tmp/test-env/..cache",
  });
  assert.equal(dotDotSibling.cacheRoot, path.resolve("/tmp/test-env/..cache"));
});

test("loadConfig validates AGY_MCP_TRANSPORT and AGY_MCP_ACP_IDLE_TIMEOUT_SEC", () => {
  const cliCfg = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_TRANSPORT: "cli",
    AGY_MCP_ACP_IDLE_TIMEOUT_SEC: "10",
  });
  assert.equal(cliCfg.transport, "cli");
  assert.equal(cliCfg.acpIdleTimeoutSec, 10);

  const acpCfg = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_TRANSPORT: "acp",
    AGY_MCP_ACP_IDLE_TIMEOUT_SEC: "3600",
  });
  assert.equal(acpCfg.transport, "acp");
  assert.equal(acpCfg.acpIdleTimeoutSec, 3600);

  for (const badTransport of ["", "stdio", "ACP", "http"]) {
    assert.throws(
      () =>
        loadConfig({
          AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
          AGY_MCP_TRANSPORT: badTransport,
        }),
      /AGY_MCP_TRANSPORT must be 'cli' or 'acp'/,
    );
  }

  for (const badIdle of ["", "9", "3601", "0", "-5", "10.5", "NaN", " 300"]) {
    assert.throws(
      () =>
        loadConfig({
          AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
          AGY_MCP_ACP_IDLE_TIMEOUT_SEC: badIdle,
        }),
      /AGY_MCP_ACP_IDLE_TIMEOUT_SEC must be an integer between 10 and 3600/,
    );
  }
});

test("loadConfig resolves stateHome and AGY_MCP_STORAGE_DIR with AGY_ORCH_STORAGE_DIR fallback", () => {
  const none = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    XDG_STATE_HOME: "/tmp/my-xdg-state",
  });
  assert.equal(none.stateHome, path.resolve("/tmp/my-xdg-state"));
  assert.equal(none.storageDir, undefined);

  const legacyOnly = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_ORCH_STORAGE_DIR: "/tmp/legacy-storage",
  });
  assert.equal(legacyOnly.storageDir, path.resolve("/tmp/legacy-storage"));

  const modernOnly = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_STORAGE_DIR: "/tmp/modern-storage",
  });
  assert.equal(modernOnly.storageDir, path.resolve("/tmp/modern-storage"));

  const both = loadConfig({
    AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
    AGY_MCP_STORAGE_DIR: "/tmp/modern-storage",
    AGY_ORCH_STORAGE_DIR: "/tmp/legacy-storage",
  });
  assert.equal(both.storageDir, path.resolve("/tmp/modern-storage"));

  for (const badStorage of ["", "   ", "bad\0path"]) {
    assert.throws(
      () =>
        loadConfig({
          AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
          AGY_MCP_STORAGE_DIR: badStorage,
        }),
      /AGY_MCP_STORAGE_DIR must not be blank/,
    );
  }

  assert.throws(
    () =>
      loadConfig({
        AGY_MCP_DEFAULT_WORKSPACE: process.cwd(),
        AGY_ORCH_STORAGE_DIR: "bad\0path",
      }),
    /AGY_ORCH_STORAGE_DIR/,
  );
});
