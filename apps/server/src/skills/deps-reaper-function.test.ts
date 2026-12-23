/**
 * `reapUnreachableSkillDeps` tests. Verifies the gating branches
 * — sandbox missing, volume missing — without exercising the underlying
 * `reapSkillVenvs` shell pipeline (covered in `deps-reaper.test.ts`).
 */

import { chmod, mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc } from "drizzle-orm";
import { err } from "neverthrow";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import type { SandboxClient } from "../sandbox/index.js";
import { expectDefined } from "../test/assertions.js";
import { createTestDatabase } from "../test/pglite.js";
import {
  createSkillDepsReaperActivities,
  type SkillDepsReaperDeps,
  skillVenvsReaperFunction,
} from "./deps-reaper-function.js";
import { loadBundledPackages } from "./pyodide-compat.js";
import { DrizzleSkillEgressStore, type SkillEgressStore } from "./store/egress.js";
import type { SkillStore } from "./store/index.js";
import { skillEgress, skillRegisterSessions } from "./store/schema.js";

vi.mock("../temporal/heartbeat.js", () => ({
  heartbeating: <T>(work: (signal: AbortSignal) => Promise<T>) =>
    work(new AbortController().signal),
}));

const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);

describe("skillVenvsReaperFunction", () => {
  it("is a cron alone, daily at 03:17", () => {
    expect(skillVenvsReaperFunction).toMatchObject({
      id: "skill-venvs-reaper",
      workflowType: "skillVenvsReaperWorkflow",
      trigger: null,
      lane: null,
      cron: { schedule: "17 3 * * *", paused: false },
    });
  });
});

/** One reap's activity over `deps`. */
function reapUnreachableSkillDeps(deps: SkillDepsReaperDeps) {
  return createSkillDepsReaperActivities(deps).reapUnreachableSkillDeps();
}

describe("reapUnreachableSkillDeps", () => {
  it("skips when no sandbox is configured", async () => {
    const store = mock<SkillStore>();

    const deps: SkillDepsReaperDeps = {
      runInTx,
      store,
      egressStore: mock<SkillEgressStore>(),
      sandbox: undefined,
      image: "cogmo-skills:test",
      depsCacheVolumeName: "deps-vol-x",
      loadBundled: loadBundledPackages,
    };
    const result = await reapUnreachableSkillDeps(deps);

    expect(result).toEqual({ skipped: true });
    expect(store.listReachableLockfileHashes).not.toHaveBeenCalled();
  });

  it("skips when no deps-cache volume name is configured", async () => {
    const store = mock<SkillStore>();
    const sandbox = mock<SandboxClient>();

    const deps: SkillDepsReaperDeps = {
      runInTx,
      store,
      egressStore: mock<SkillEgressStore>(),
      sandbox,
      image: "cogmo-skills:test",
      depsCacheVolumeName: undefined,
      loadBundled: loadBundledPackages,
    };
    const result = await reapUnreachableSkillDeps(deps);

    expect(result).toEqual({ skipped: true });
    expect(store.listReachableLockfileHashes).not.toHaveBeenCalled();
  });

  it("runs the venv sweep when a sandbox and a volume are configured", async () => {
    const store = mock<SkillStore>();
    store.listReachableLockfileHashes.mockResolvedValue(new Set());
    const sandbox = mock<SandboxClient>();
    sandbox.ensureImagePresent.mockResolvedValue();
    sandbox.create.mockRejectedValue(new Error("no daemon in this test"));

    const deps: SkillDepsReaperDeps = {
      runInTx,
      store,
      egressStore: mock<SkillEgressStore>(),
      sandbox,
      image: "cogmo-skills:test",
      depsCacheVolumeName: "deps-vol-x",
      loadBundled: loadBundledPackages,
    };
    const result = await reapUnreachableSkillDeps(deps);

    expect(store.listReachableLockfileHashes).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      venvs: { reapedHashes: [], error: "transport_failed" },
      wasmWheels: { skipped: true },
    });
  });

  it("reaps the wasm wheel directories with the reachable set under the installed Pyodide release", async () => {
    const { version } = (await loadBundledPackages())._unsafeUnwrap();
    const wheelsRoot = await mkdtemp(join(tmpdir(), "deps-reaper-wheels-"));
    const reachable = `${"a".repeat(64)}-pyodide${version}`;
    try {
      const unreachable = `${"b".repeat(64)}-pyodide${version}`;
      const previousRelease = `${"a".repeat(64)}-pyodide0.0.1`;
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      for (const name of [reachable, unreachable, previousRelease]) {
        await mkdir(join(wheelsRoot, name));
        await chmod(join(wheelsRoot, name), 0o555);
        await utimes(join(wheelsRoot, name), eightDaysAgo, eightDaysAgo);
      }
      const store = mock<SkillStore>();
      store.listReachableLockfileHashes.mockResolvedValue(new Set(["a".repeat(64)]));

      const deps: SkillDepsReaperDeps = {
        runInTx,
        store,
        egressStore: mock<SkillEgressStore>(),
        sandbox: undefined,
        image: "cogmo-skills:test",
        depsCacheVolumeName: undefined,
        wheelsRoot,
        loadBundled: loadBundledPackages,
      };
      const result = await reapUnreachableSkillDeps(deps);

      expect(result).toEqual({
        venvs: { skipped: true },
        wasmWheels: { reapedDirs: expect.arrayContaining([unreachable, previousRelease]) },
      });
      expect(await readdir(wheelsRoot)).toEqual([reachable]);
    } finally {
      await chmod(join(wheelsRoot, reachable), 0o755).catch(() => {});
      await rm(wheelsRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "still reports bundled_unreadable when the tmp sweep itself fails",
    async () => {
      const wheelsRoot = await mkdtemp(join(tmpdir(), "deps-reaper-wheels-"));
      try {
        await chmod(wheelsRoot, 0o000);
        const store = mock<SkillStore>();
        store.listReachableLockfileHashes.mockResolvedValue(new Set());

        const deps: SkillDepsReaperDeps = {
          runInTx,
          store,
          egressStore: mock<SkillEgressStore>(),
          sandbox: undefined,
          image: "cogmo-skills:test",
          depsCacheVolumeName: undefined,
          wheelsRoot,
          loadBundled: async () =>
            err({ kind: "bundled_unreadable" as const, message: "pyodide-lock.json: ENOENT" }),
        };
        const result = await reapUnreachableSkillDeps(deps);

        expect(result).toMatchObject({
          wasmWheels: { reapedDirs: [], error: "bundled_unreadable" },
        });
      } finally {
        await chmod(wheelsRoot, 0o700);
        await rm(wheelsRoot, { recursive: true, force: true });
      }
    },
  );

  it("sweeps only the wheel root's stale tmp dirs when Pyodide's lockfile cannot be read", async () => {
    const wheelsRoot = await mkdtemp(join(tmpdir(), "deps-reaper-wheels-"));
    const unreachable = `${"b".repeat(64)}-pyodide314.0.7`;
    try {
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      await mkdir(join(wheelsRoot, unreachable));
      await utimes(join(wheelsRoot, unreachable), eightDaysAgo, eightDaysAgo);
      const staleTmp = `${"c".repeat(64)}-pyodide0.0.1.tmp.leftover`;
      await mkdir(join(wheelsRoot, staleTmp));
      await utimes(join(wheelsRoot, staleTmp), eightDaysAgo, eightDaysAgo);
      const store = mock<SkillStore>();
      store.listReachableLockfileHashes.mockResolvedValue(new Set());

      const deps: SkillDepsReaperDeps = {
        runInTx,
        store,
        egressStore: mock<SkillEgressStore>(),
        sandbox: undefined,
        image: "cogmo-skills:test",
        depsCacheVolumeName: undefined,
        wheelsRoot,
        loadBundled: async () =>
          err({ kind: "bundled_unreadable" as const, message: "pyodide-lock.json: ENOENT" }),
      };
      const result = await reapUnreachableSkillDeps(deps);

      expect(result).toEqual({
        venvs: { skipped: true },
        wasmWheels: { reapedDirs: [], error: "bundled_unreadable" },
      });
      expect(await readdir(wheelsRoot)).toEqual([unreachable]);
    } finally {
      await rm(wheelsRoot, { recursive: true, force: true });
    }
  });
});

describe("purgeSkillEgressLog", () => {
  it("deletes expired rows where neither a sandbox nor a wheel root is configured", async () => {
    const egressStore = mock<SkillEgressStore>();
    egressStore.deleteExpiredEgress.mockResolvedValue(3);

    const result = await createSkillDepsReaperActivities({
      runInTx,
      store: mock<SkillStore>(),
      egressStore,
      sandbox: undefined,
      image: "cogmo-skills:test",
      depsCacheVolumeName: undefined,
      loadBundled: loadBundledPackages,
    }).purgeSkillEgressLog();

    expect(result).toEqual({ deleted: 3 });
  });

  it("repeats nothing on the retry after an attempt whose result was lost", async () => {
    const { db, tx, close } = await createTestDatabase();
    onTestFinished(close);
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const [session] = await db
      .insert(skillRegisterSessions)
      .values({
        skillName: "weather",
        tipSha: "a".repeat(40),
        phase: "done",
        expiresAt: daysAgo(90),
      })
      .returning({ id: skillRegisterSessions.id });
    const request = (path: string) => ({
      registerSessionId: expectDefined(session, "session").id,
      credentialClass: "verify_install" as const,
      method: "GET",
      origin: "https://api.test",
      path,
      requestBytes: 0,
    });
    const ended = { outcome: "forwarded" as const, status: 200, responseBytes: 1 };
    await db.insert(skillEgress).values([
      { ...request("/expired"), ...ended, createdAt: daysAgo(31) },
      { ...request("/young"), ...ended, createdAt: daysAgo(1) },
      { ...request("/pending"), outcome: "pending", createdAt: daysAgo(90) },
    ]);
    const { purgeSkillEgressLog } = createSkillDepsReaperActivities({
      runInTx: tx,
      store: mock<SkillStore>(),
      egressStore: new DrizzleSkillEgressStore(),
      sandbox: undefined,
      image: "cogmo-skills:test",
      depsCacheVolumeName: undefined,
      loadBundled: loadBundledPackages,
    });

    await purgeSkillEgressLog();
    const retried = await purgeSkillEgressLog();

    expect(retried).toEqual({ deleted: 0 });
    const kept = await db
      .select({ path: skillEgress.path })
      .from(skillEgress)
      .orderBy(asc(skillEgress.path));
    expect(kept).toEqual([{ path: "/pending" }, { path: "/young" }]);
  });
});
