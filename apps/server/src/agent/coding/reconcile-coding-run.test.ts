import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore, type OwedEventStore } from "../../temporal/store/index.js";
import { expectOk } from "../../test/assertions.js";
import { parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { type ReconcileCodingRunArgs, reconcileCodingRun } from "./reconcile-coding-run.js";
import { DrizzleCodingStore } from "./store/index.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => log } }));

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCodingStore();
const owedEvents = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const JOB = "coding-task-start:task-start-x";
const CHILD = "run-a";

function deps() {
  return {
    runInTx: tx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
  };
}

async function queuedTask(): Promise<string> {
  const repo = await tx((trx) =>
    store
      .insertRepo(trx, {
        name: "cogmo",
        localPath: "/srv/cogmo",
        defaultBranch: "main",
        remoteUrl: "git@github.com:user/cogmo.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        authorRunsCode: true,
        verifyInstallCommand: null,
        taskTokenBudget: 1000,
        taskWallTimeSeconds: 60,
        maxConcurrentTasks: 1,
      })
      .then(expectOk),
  );
  const task = await tx((trx) =>
    store.insertTask(trx, { repoId: repo.id, goal: "g", triggerSource: "user", backend: "claude" }),
  );
  return task.id;
}

function report(
  taskId: string,
  overrides: Partial<ReconcileCodingRunArgs>,
): ReconcileCodingRunArgs {
  return {
    functionId: "coding-task-start",
    jobId: JOB,
    childRunId: CHILD,
    reason: "timed_out",
    phase: "planning",
    taskId,
    ...overrides,
  };
}

async function owedIds(): Promise<string[]> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 10 }));
  return due.flatMap((d) => (d.kind === "parsed" ? [d.row.eventId] : []));
}

describe("reconcileCodingRun", () => {
  it("fails a task the reported execution still owns, with a fixed detail", async () => {
    const taskId = await queuedTask();
    await tx((trx) =>
      store.transitionTaskStatus(trx, taskId, "queued", "planning", { claim: `${JOB}@${CHILD}` }),
    );

    expect(await reconcileCodingRun(deps(), report(taskId, {}))).toEqual({
      kind: "failed_owned",
    });

    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("run_terminated");
    expect(row?.failureDetail).toBe(`coding-task-start run ${JOB} ended: timed_out in planning`);
    expect(await owedIds()).toEqual([`task-failed-${taskId}`]);
  });

  it("fails a task still at its trigger when the child never claimed it", async () => {
    const taskId = await queuedTask();

    expect(
      await reconcileCodingRun(deps(), report(taskId, { childRunId: null, phase: null })),
    ).toEqual({ kind: "failed_at_trigger" });

    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("failed");
    expect(row?.failureDetail).toBe(`coding-task-start run ${JOB} ended: timed_out`);
    expect(await owedIds()).toEqual([`task-failed-${taskId}`]);
  });

  it("leaves a task another execution claimed", async () => {
    const taskId = await queuedTask();
    await tx((trx) =>
      store.transitionTaskStatus(trx, taskId, "queued", "planning", { claim: "other@run-b" }),
    );

    expect(await reconcileCodingRun(deps(), report(taskId, {}))).toEqual({ kind: "unchanged" });
    expect((await tx((trx) => store.getTask(trx, taskId)))?.status).toBe("planning");
    expect(await owedIds()).toEqual([]);
  });

  it("leaves a task its run already parked", async () => {
    const taskId = await queuedTask();
    await parkCodingTaskAt(tx, store, taskId, "awaiting_approval");

    expect(await reconcileCodingRun(deps(), report(taskId, {}))).toEqual({ kind: "unchanged" });
    expect((await tx((trx) => store.getTask(trx, taskId)))?.status).toBe("awaiting_approval");
  });

  it("fails a task whose dead run's claim commits between the reconcile's reads", async () => {
    const taskId = await queuedTask();
    const claim = () =>
      tx((trx) =>
        store.transitionTaskStatus(trx, taskId, "queued", "planning", {
          claim: `${JOB}@${CHILD}`,
        }),
      );
    let claimed = false;
    // The claim activity, still running after its run ended, commits once
    // the reconcile's first transaction does.
    const runInTx: Transactor = async (cb) => {
      const result = await tx(cb);
      if (!claimed) {
        claimed = true;
        await claim();
      }
      return result;
    };

    const verdict = await reconcileCodingRun({ ...deps(), runInTx }, report(taskId, {}));

    expect(verdict.kind).not.toBe("unchanged");
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("run_terminated");
    expect(await owedIds()).toEqual([`task-failed-${taskId}`]);
  });

  it("logs a refused task-failed and still fails the task", async () => {
    const taskId = await queuedTask();
    const refused = [
      {
        kind: "refused" as const,
        eventId: `task-failed-${taskId}`,
        reason: "invalid_event" as const,
      },
    ];
    const refusing = mock<Pick<OwedEventStore, "record">>();
    refusing.record.mockResolvedValue(refused);

    expect(
      await reconcileCodingRun(
        { ...deps(), owedEvents: refusing },
        report(taskId, { childRunId: null, phase: null }),
      ),
    ).toEqual({ kind: "failed_at_trigger" });
    expect(log.error).toHaveBeenCalledWith(
      { taskId, refused: [{ eventId: `task-failed-${taskId}`, reason: "invalid_event" }] },
      "task-failed refused",
    );
  });

  it("leaves an execute's task when the trigger carries no stamp", async () => {
    const taskId = await queuedTask();
    await parkCodingTaskAt(tx, store, taskId, "awaiting_approval");

    expect(
      await reconcileCodingRun(
        deps(),
        report(taskId, { functionId: "coding-task-execute", childRunId: null }),
      ),
    ).toEqual({ kind: "unchanged" });
  });
});
