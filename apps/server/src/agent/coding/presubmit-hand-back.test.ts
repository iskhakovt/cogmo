import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  FAILED_SUITE_FINDINGS,
  fakeCodingSandbox,
  insertCodingTaskAt,
  REFUSED_PRESUBMIT_VERDICT,
} from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { failPresubmit, handBackForFix, releaseVerifySandbox } from "./presubmit-hand-back.js";
import { DrizzleCodingStore } from "./store/index.js";

/** An attempt whose activity is live: its cancellation never fires. */
const LIVE = new AbortController().signal;

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCodingStore();
const owedEvents = new DrizzleOwedEventStore();
let askpassBaseDir: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  askpassBaseDir = mkdtempSync(join(tmpdir(), "cogmo-hand-back-"));
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
  rmSync(askpassBaseDir, { recursive: true, force: true });
});

const TOKEN = REFUSED_PRESUBMIT_VERDICT.runId;
const ASSIGNMENT = { type: "host-path", branch: "cogmo/t", worktreePath: "/worktrees/t" } as const;

/** A task the verify run `TOKEN` claimed at `verifying`, holding its refusal at pass 0. */
async function refusedTask(): Promise<string> {
  const taskId = await insertCodingTaskAt(tx, store, "pending_verify", ASSIGNMENT);
  await tx((trx) =>
    store.transitionTaskStatus(trx, taskId, "pending_verify", "verifying", { claim: TOKEN }),
  );
  await tx((trx) => store.setTaskPresubmitVerdict(trx, taskId, REFUSED_PRESUBMIT_VERDICT));
  return taskId;
}

function deps() {
  const fake = fakeCodingSandbox();
  return {
    fake,
    deps: {
      runInTx: tx,
      store,
      owedEvents,
      relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
      sandbox: fake.sandbox,
      askpassBaseDir,
    },
  };
}

async function owed(): Promise<string[]> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return due.flatMap((d) => (d.kind === "parsed" ? [d.row.eventId] : []));
}

const row = async (taskId: string) =>
  expectDefined(await tx((trx) => store.getTask(trx, taskId)), "the task");

describe("releaseVerifySandbox", () => {
  it("removes the task's containers and its askpass dir once the run owns the task", async () => {
    const taskId = await refusedTask();
    const d = deps();
    mkdirSync(join(askpassBaseDir, taskId), { recursive: true });

    expect(expectOk(await releaseVerifySandbox(d.deps, { taskId, token: TOKEN }, LIVE))).toBe(
      "released",
    );

    expect(d.fake.teardownCalls()).toBe(1);
    expect(existsSync(join(askpassBaseDir, taskId))).toBe(false);
  });

  it("still releases the askpass dir when the removal fails", async () => {
    const taskId = await refusedTask();
    const d = deps();
    vi.mocked(d.fake.sandbox.deleteByTaskId).mockRejectedValue(new Error("daemon refused"));
    mkdirSync(join(askpassBaseDir, taskId), { recursive: true });

    expect(expectOk(await releaseVerifySandbox(d.deps, { taskId, token: TOKEN }, LIVE))).toBe(
      "released",
    );
    expect(existsSync(join(askpassBaseDir, taskId))).toBe(false);
  });

  it("removes the scratch directory once the containers' removal is confirmed, else keeps it", async () => {
    const worktreePath = join(askpassBaseDir, "wt");
    const taskId = await insertCodingTaskAt(tx, store, "pending_verify", {
      ...ASSIGNMENT,
      worktreePath,
    });
    await tx((trx) =>
      store.transitionTaskStatus(trx, taskId, "pending_verify", "verifying", { claim: TOKEN }),
    );
    const d = deps();
    mkdirSync(`${worktreePath}.verify`);

    vi.mocked(d.fake.sandbox.deleteByTaskId).mockRejectedValueOnce(new Error("daemon refused"));
    expectOk(await releaseVerifySandbox(d.deps, { taskId, token: TOKEN }, LIVE));
    expect(existsSync(`${worktreePath}.verify`)).toBe(true);

    expectOk(await releaseVerifySandbox(d.deps, { taskId, token: TOKEN }, LIVE));
    expect(existsSync(`${worktreePath}.verify`)).toBe(false);
  });

  it("removes nothing of a task the run no longer holds", async () => {
    const taskId = await refusedTask();
    const d = deps();
    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));

    expect(
      (await releaseVerifySandbox(d.deps, { taskId, token: TOKEN }, LIVE))._unsafeUnwrapErr(),
    ).toEqual({ kind: "left", via: "ended", status: "cancelled" });
    expect(d.fake.teardownCalls()).toBe(0);
  });

  it("removes nothing once its attempt is past its timeout", async () => {
    const taskId = await refusedTask();
    const d = deps();
    const timedOut = new AbortController();
    timedOut.abort();

    await expect(
      releaseVerifySandbox(d.deps, { taskId, token: TOKEN }, timedOut.signal),
    ).rejects.toThrow();
    expect(d.fake.teardownCalls()).toBe(0);
  });

  it("leaves the askpass dir of an exit that took the task during the removal", async () => {
    const taskId = await refusedTask();
    const d = deps();
    vi.mocked(d.fake.sandbox.deleteByTaskId).mockImplementation(async () => {
      // The attempt outlived its timeout: the run's exit failed the task and
      // its teardown wrote the salvage's askpass dir.
      await tx((trx) =>
        store.failTaskIfOwned(trx, taskId, TOKEN, {
          reason: "run_terminated",
          detail: "releaseVerifySandbox timed out",
        }),
      );
      mkdirSync(join(askpassBaseDir, taskId), { recursive: true });
    });

    expect(
      (await releaseVerifySandbox(d.deps, { taskId, token: TOKEN }, LIVE))._unsafeUnwrapErr(),
    ).toEqual({ kind: "left", via: "ended", status: "failed" });
    expect(existsSync(join(askpassBaseDir, taskId))).toBe(true);
  });
});

describe("handBackForFix", () => {
  it("parks the task at pending_fix with the next pass's presubmit-refused owed", async () => {
    const taskId = await refusedTask();
    await tx((trx) => store.setOwnedTaskFields(trx, taskId, TOKEN, { verifyOutput: "out" }));
    const d = deps();

    expect(expectOk(await handBackForFix(d.deps, { taskId, token: TOKEN, fixPass: 0 }))).toBe(
      "handed_off",
    );

    const task = await row(taskId);
    expect(task.status).toBe("pending_fix");
    expect(task.verifyOutput).toBeNull();
    expect(await owed()).toEqual([`presubmit-refused-${taskId}-f1`]);
    expect(d.deps.relay.wake).toHaveBeenCalled();
  });

  it("hands a failed suite back on its findings, with no verdict", async () => {
    const taskId = await insertCodingTaskAt(tx, store, "pending_verify", ASSIGNMENT);
    await tx((trx) =>
      store.transitionTaskStatus(trx, taskId, "pending_verify", "verifying", { claim: TOKEN }),
    );
    await tx((trx) =>
      store.setOwnedTaskFields(trx, taskId, TOKEN, {
        verifyFindings: { ...FAILED_SUITE_FINDINGS, runId: TOKEN },
      }),
    );

    expect(expectOk(await handBackForFix(deps().deps, { taskId, token: TOKEN, fixPass: 0 }))).toBe(
      "handed_off",
    );

    expect(await row(taskId)).toMatchObject({ status: "pending_fix", presubmitFixPasses: 1 });
    expect(await owed()).toEqual([`presubmit-refused-${taskId}-f1`]);
  });

  it("leaves a task another run claimed, owing nothing", async () => {
    const taskId = await refusedTask();
    const d = deps();
    await db.execute(sql`UPDATE coding_tasks SET claimed_by_run_id = 'other' WHERE id = ${taskId}`);

    const handedBack = await handBackForFix(d.deps, { taskId, token: TOKEN, fixPass: 0 });

    expect(handedBack._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "moved",
      status: "verifying",
    });
    expect((await row(taskId)).status).toBe("verifying");
    expect(await owed()).toEqual([]);
  });

  it("leaves a task cancelled before the hand-back", async () => {
    const taskId = await refusedTask();
    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));

    expect(
      (await handBackForFix(deps().deps, { taskId, token: TOKEN, fixPass: 0 }))._unsafeUnwrapErr(),
    ).toEqual({ kind: "left", via: "ended", status: "cancelled" });
    expect(await owed()).toEqual([]);
  });

  describe("repeated under the token that already handed the task back", () => {
    const FIX_RUN = "coding-task-execute-fix-t@run-2";

    async function handedBackTask(): Promise<string> {
      const taskId = await refusedTask();
      expectOk(await handBackForFix(deps().deps, { taskId, token: TOKEN, fixPass: 0 }));
      return taskId;
    }

    it("returns its success, moving no pass and owing nothing more", async () => {
      const taskId = await handedBackTask();
      const d = deps();

      expect(expectOk(await handBackForFix(d.deps, { taskId, token: TOKEN, fixPass: 0 }))).toBe(
        "handed_off",
      );

      expect(await row(taskId)).toMatchObject({ status: "pending_fix", presubmitFixPasses: 1 });
      expect(await owed()).toEqual([`presubmit-refused-${taskId}-f1`]);
      expect(d.deps.relay.wake).toHaveBeenCalledTimes(1);
    });

    it("returns its success once the fix pass holds the task", async () => {
      const taskId = await handedBackTask();
      await tx((trx) =>
        store.transitionTaskStatus(trx, taskId, "pending_fix", "executing", {
          claim: FIX_RUN,
          fixPasses: 1,
        }),
      );

      expect(
        expectOk(await handBackForFix(deps().deps, { taskId, token: TOKEN, fixPass: 0 })),
      ).toBe("handed_off");
      expect(await row(taskId)).toMatchObject({ status: "executing", claimedByRunId: FIX_RUN });
    });

    it("returns ended for a task cancelled before the fix pass took it", async () => {
      const taskId = await handedBackTask();
      await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));

      expect(
        (
          await handBackForFix(deps().deps, { taskId, token: TOKEN, fixPass: 0 })
        )._unsafeUnwrapErr(),
      ).toEqual({ kind: "left", via: "ended", status: "cancelled" });
    });
  });
});

describe("failPresubmit", () => {
  it("fails the owned task with the failure its verdict stands for", async () => {
    const taskId = await refusedTask();

    expect((await failPresubmit(deps().deps, { taskId, token: TOKEN }))._unsafeUnwrapErr()).toEqual(
      { kind: "recorded", reason: "presubmit_refused" },
    );
    const task = await row(taskId);
    expect(task.status).toBe("failed");
    expect(task.failureDetail).toBe(REFUSED_PRESUBMIT_VERDICT.findings.join("\n"));
  });
});
