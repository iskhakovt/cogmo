import { availableParallelism } from "node:os";
import { defineConfig, defineProject } from "vitest/config";

/** Integration worker count. Set explicitly because `test/integration-setup.ts`
 * starts one Inngest dev server per worker slot, and `globalSetup` runs before
 * Vitest resolves its own default. That default, one per CPU but one, has no
 * ceiling, so this caps it at 8. Each slot publishes two ports, and at 31
 * slots rootless Docker was observed failing to publish them (`bind: address
 * already in use`); another session shared that daemon, so the cause isn't
 * isolated. Override with `INTEGRATION_MAX_WORKERS=N`. */
const INTEGRATION_MAX_WORKERS = (() => {
  const v = Number(process.env.INTEGRATION_MAX_WORKERS);
  return Number.isFinite(v) && v >= 1 ? v : Math.min(Math.max(availableParallelism() - 1, 1), 8);
})();

/** Mirror the Testcontainers port-forwarder sidecar off Docker Hub. Must be set
 * here: `testcontainers` reads `SSHD_CONTAINER_IMAGE` at import time, so the
 * helper that starts the forwarder is already too late. Bump with the
 * `testcontainers` version — this is 12.2.1's own default, and a stale tag
 * silently downgrades the sidecar. */
process.env.SSHD_CONTAINER_IMAGE ??= "mirror.gcr.io/testcontainers/sshd:1.4.0";

/** Defaults to 2 — matches the parallelism of CI's 2-core runners.
 * Override with `PYODIDE_MAX_WORKERS=N` on bigger dev boxes if 2 leaves
 * perf on the table. */
const PYODIDE_MAX_WORKERS = (() => {
  const v = Number(process.env.PYODIDE_MAX_WORKERS);
  return Number.isFinite(v) && v >= 1 ? v : 2;
})();

/** Files that actually load Pyodide (3–6s cold-start per WASM init).
 * Routed to the `unit-pyodide` project so their parallelism is capped.
 * Membership rule: file must directly load Pyodide (`loadPyodide`,
 * `runOnWorker`) or transitively via `SkillRunner.invoke()` calls. Files
 * that only call `register()` (no Pyodide; tree-sitter classifier
 * instead) or assert on a pinned version (no WASM load) stay in `unit`. */
const PYODIDE_HEAVY_UNIT_GLOBS: readonly string[] = [
  "src/skills/runner.test.ts",
  "src/skills/runner.register.test.ts",
  "src/skills/worker-wasm/host.test.ts",
];

/**
 * `git commit` spawns `git maintenance run --auto --detach`, and that detached
 * process goes on writing inside `.git/` after the commit command has already
 * returned. A fixture that builds a repo under `tmpdir()` and removes it in
 * teardown races that writer, and `fs.rm` fails with `ENOTEMPTY` on whichever
 * directory it was mid-way through — `.git/info` in practice. Around twenty
 * test files across every tier drive real `git`, so the switch belongs here
 * rather than in each fixture: `GIT_CONFIG_COUNT` and its numbered key/value
 * pairs are git's documented way to inject config into every subprocess
 * without writing a config file.
 */
const GIT_NO_BACKGROUND_MAINTENANCE = {
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
} as const;

/** Builds the schema dump `createTestDatabase()` restores; every project that
 * reaches it lists this. */
const PGLITE_SETUP = "./src/test/pglite-setup.ts";

/** Shared by both unit projects. `HINDSIGHT_URL`, `HINDSIGHT_API_KEY` and
 * `INNGEST_BASE_URL` are required by the runtime schema in `src/env.ts` —
 * any test that touches code importing the full `env` (e.g. `db/index.ts`,
 * `health.ts`) needs them populated. Unit tests mock the actual stores so
 * the URLs are never hit. */
const UNIT_ENV = {
  NODE_ENV: "test",
  HINDSIGHT_URL: "http://localhost:8080",
  HINDSIGHT_API_KEY: "unit-test-hindsight-key",
  INNGEST_BASE_URL: "http://localhost:8288",
  ...GIT_NO_BACKGROUND_MAINTENANCE,
} as const;

/** `vitest.stryker.config.ts` runs this project alone. */
export const UNIT_PROJECT = defineProject({
  test: {
    name: "unit",
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Pyodide-heavy files routed to `unit-pyodide` (capped parallelism).
    exclude: [
      "src/**/*.integration.test.ts",
      "src/**/*.e2e.test.ts",
      "src/**/*.live.test.ts",
      ...PYODIDE_HEAVY_UNIT_GLOBS,
    ],
    globalSetup: PGLITE_SETUP,
    // Margin for `beforeAll` hooks that build PGlite databases or git
    // fixtures under parallel CPU contention.
    hookTimeout: 30_000,
    env: UNIT_ENV,
  },
});

export default defineConfig({
  test: {
    reporters: ["default", "junit"],
    outputFile: { junit: "test-results/junit.xml" },
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "coverage",
    },
    projects: [
      UNIT_PROJECT,
      {
        test: {
          // Caps parallelism so Vitest's default `maxWorkers`
          // (`os.availableParallelism()`) doesn't oversubscribe disk/CPU
          // during WASM cold-start. `2` matches CI's effective parallelism;
          // bigger dev boxes can override via `PYODIDE_MAX_WORKERS`.
          //
          // `sequence.groupOrder` is what makes the per-project cap
          // possible: projects sharing a `groupOrder` share one worker
          // pool, so putting pyodide and unit in the same group would
          // force a single `maxWorkers` value across both tiers (either
          // pessimising `unit` by capping it at 2, or removing the
          // pyodide cap by inheriting unit's default — both bad).
          // Running pyodide in groupOrder 1 lets each tier keep its own
          // worker config. Sequential isn't a regression: empirically
          // CI's Unit Tests check is marginally faster than the
          // previous interleaved layout (no cross-tier disk/CPU
          // contention).
          name: "unit-pyodide",
          environment: "node",
          include: PYODIDE_HEAVY_UNIT_GLOBS,
          maxWorkers: PYODIDE_MAX_WORKERS,
          sequence: { groupOrder: 1 },
          globalSetup: PGLITE_SETUP,
          hookTimeout: 30_000,
          // 60s covers full Pyodide cold-start + a non-trivial WASM run.
          // Tighter per-test budgets (e.g. host.test.ts's 15s wall-clock
          // cap test) still apply via inline `{ timeout }` overrides.
          testTimeout: 60_000,
          env: UNIT_ENV,
        },
      },
      {
        test: {
          name: "integration",
          environment: "node",
          include: ["src/**/*.integration.test.ts"],
          globalSetup: ["./test/integration-setup.ts", PGLITE_SETUP],
          setupFiles: ["./test/integration-setup-per-file.ts"],
          maxWorkers: INTEGRATION_MAX_WORKERS,
          // Its own group: Vitest refuses projects with different `maxWorkers`
          // in one `groupOrder`, which `test:all` would otherwise hit.
          sequence: { groupOrder: 2 },
          // 90s for the image-gen test in record mode (fal call + 2x LLM round trips).
          // Replay is much faster but one bound covers both modes.
          testTimeout: 90_000,
          hookTimeout: 600_000,
          env: {
            NODE_ENV: "test",
            // Surface transient container/network blips as hard failures
            // instead of letting withRetry mask them. See src/util/with-retry.ts.
            RETRY_DISABLED: "true",
            // The dev server fires crons on schedule; the catalog refresh would
            // fetch from GitHub mid-run and swap every file's limits.
            MODEL_CATALOG_URL: "off",
            ...GIT_NO_BACKGROUND_MAINTENANCE,
          },
        },
      },
      {
        test: {
          // Real provider endpoints, billed per run: the provider behaviour
          // that replay can't show (design/prompt-caching.md → Live tier).
          // Every file skips unless `LIVE=1` and its provider's key are set,
          // and none of `test`, `test:integration` or `test:e2e` selects this
          // project. Run with `pnpm test:live`.
          name: "live",
          environment: "node",
          include: ["src/**/*.live.test.ts"],
          globalSetup: PGLITE_SETUP,
          testTimeout: 300_000,
          env: {
            NODE_ENV: "test",
          },
        },
      },
      {
        test: {
          name: "e2e",
          environment: "node",
          include: ["src/**/*.e2e.test.ts"],
          globalSetup: "./test/e2e-setup.ts",
          testTimeout: 120_000,
          hookTimeout: 600_000,
          env: {
            NODE_ENV: "test",
            ...GIT_NO_BACKGROUND_MAINTENANCE,
          },
        },
      },
    ],
  },
});
