import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectOk } from "../../test/assertions.js";
import { codingTaskRow, fakeCodingSandbox, parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { handOffToVerify, readHandOff } from "./execute-outcomes.js";
import { type CodingStore, DrizzleCodingStore } from "./store/index.js";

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

const TOKEN = "coding-task-execute:plan-approved-t@run-1";
const SANDBOX_BLOCK = {
  sandbox: {
    backend: "fake",
    created_at: "2026-12-21T10:00:00.000Z",
    provisioned: { cpu: 1, memory_bytes: 1 },
  },
};

/** A task the run owns at `executing`, with the sandbox block its create wrote. */
async function executingTask(): Promise<string> {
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
  await parkCodingTaskAt(tx, store, task.id, "awaiting_approval");
  await tx((trx) => store.approvePlanIfPending(trx, task.id, new Date()));
  await tx((trx) =>
    store.transitionTaskStatus(trx, task.id, "awaiting_approval", "executing", { claim: TOKEN }),
  );
  await tx((trx) => store.setTaskResourceUsage(trx, task.id, TOKEN, SANDBOX_BLOCK));
  return task.id;
}

function deps() {
  const fake = fakeCodingSandbox();
  const order: string[] = [];
  vi.mocked(fake.sandbox.deleteByTaskId).mockImplementation(async () => {
    order.push("delete");
  });
  const relay = {
    wake: vi.fn<() => Promise<void>>().mockImplementation(async () => {
      order.push("wake");
    }),
  };
  return {
    order,
    sandbox: fake.sandbox,
    deps: { runInTx: tx, store, owedEvents, relay, sandbox: fake.sandbox },
  };
}

async function owed(): Promise<Array<{ name: string; id: string }>> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return due.flatMap((d) =>
    d.kind === "parsed" ? [{ name: d.row.event.name, id: d.row.eventId }] : [],
  );
}

describe("handOffToVerify", () => {
  it("removes the container, then parks the task at pending_verify with cli-done owed", async () => {
    const taskId = await executingTask();
    const d = deps();

    expect(expectOk(await handOffToVerify(d.deps, { taskId, token: TOKEN, fixPass: 0 }))).toBe(
      "handed_off",
    );

    expect(d.order).toEqual(["delete", "wake"]);
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("pending_verify");
    expect(row?.resourceUsage?.sandbox?.deleted_at).toEqual(expect.any(String));
    expect(await owed()).toEqual([{ name: "coding/task/cli-done", id: `cli-done-${taskId}` }]);
  });

  it("owes the fix pass's cli-done under its pass", async () => {
    const taskId = await executingTask();

    expectOk(await handOffToVerify(deps().deps, { taskId, token: TOKEN, fixPass: 2 }));

    expect(await owed()).toEqual([{ name: "coding/task/cli-done", id: `cli-done-${taskId}-f2` }]);
  });

  it("hands off with no deleted_at stamp when the removal is unconfirmed", async () => {
    const taskId = await executingTask();
    const d = deps();
    vi.mocked(d.sandbox.deleteByTaskId).mockRejectedValue(new Error("not confirmed gone"));

    expectOk(await handOffToVerify(d.deps, { taskId, token: TOKEN, fixPass: 0 }));

    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("pending_verify");
    expect(row?.resourceUsage?.sandbox?.deleted_at).toBeUndefined();
  });

  it("removes, moves and owes nothing for a run that no longer owns the task", async () => {
    const taskId = await executingTask();
    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));
    const d = deps();

    const result = await handOffToVerify(d.deps, { taskId, token: TOKEN, fixPass: 0 });

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "left", via: "ended", status: "cancelled" });
    expect(d.sandbox.deleteByTaskId).not.toHaveBeenCalled();
    expect(await owed()).toEqual([]);
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.resourceUsage?.sandbox?.deleted_at).toBeUndefined();
  });

  it("refuses another run's token at executing", async () => {
    const taskId = await executingTask();

    const d = deps();
    const result = await handOffToVerify(d.deps, { taskId, token: "other@run-2", fixPass: 0 });

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "left", via: "moved", status: "executing" });
    expect(d.sandbox.deleteByTaskId).not.toHaveBeenCalled();
    expect((await tx((trx) => store.getTask(trx, taskId)))?.status).toBe("executing");
    expect(await owed()).toEqual([]);
  });
});

describe("readHandOff", () => {
  it("reads a parked hand-off, and what verify did after it, as handed off", async () => {
    const taskId = await executingTask();
    expectOk(await handOffToVerify(deps().deps, { taskId, token: TOKEN, fixPass: 0 }));
    const args = { taskId, token: TOKEN, fixPass: 0 };

    expect(await readHandOff({ runInTx: tx, store }, args)).toBe("handed_off");

    await tx((trx) =>
      store.transitionTaskStatus(trx, taskId, "pending_verify", "verifying", { claim: "verify@r" }),
    );
    expect(await readHandOff({ runInTx: tx, store }, args)).toBe("handed_off");

    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));
    expect(await readHandOff({ runInTx: tx, store }, args)).toBe("handed_off");
  });

  it("reads a hand-off cancelled before verify claimed it as ended, the run's to clean up", async () => {
    const taskId = await executingTask();
    expectOk(await handOffToVerify(deps().deps, { taskId, token: TOKEN, fixPass: 0 }));
    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));

    expect(await readHandOff({ runInTx: tx, store }, { taskId, token: TOKEN, fixPass: 0 })).toBe(
      "ended",
    );
  });

  it("reads a task the run still holds as moved, and one that ended under it as ended", async () => {
    const taskId = await executingTask();
    const args = { taskId, token: TOKEN, fixPass: 0 };

    expect(await readHandOff({ runInTx: tx, store }, args)).toBe("moved");

    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));
    expect(await readHandOff({ runInTx: tx, store }, args)).toBe("ended");
  });

  it.each([
    { status: "pending_verify", claimedByRunId: TOKEN, passes: 0, disposition: "handed_off" },
    { status: "verifying", claimedByRunId: "verify@r", passes: 0, disposition: "handed_off" },
    { status: "pushed", claimedByRunId: "verify@r", passes: 0, disposition: "handed_off" },
    { status: "pr_open", claimedByRunId: "verify@r", passes: 0, disposition: "handed_off" },
    { status: "pending_fix", claimedByRunId: "verify@r", passes: 1, disposition: "handed_off" },
    { status: "executing", claimedByRunId: "fix@r", passes: 1, disposition: "handed_off" },
    { status: "failed", claimedByRunId: "verify@r", passes: 0, disposition: "handed_off" },
    { status: "cancelled", claimedByRunId: "verify@r", passes: 0, disposition: "handed_off" },
    { status: "executing", claimedByRunId: TOKEN, passes: 0, disposition: "moved" },
    { status: "executing", claimedByRunId: "other@r", passes: 0, disposition: "moved" },
    { status: "failed", claimedByRunId: TOKEN, passes: 0, disposition: "ended" },
    { status: "cancelled", claimedByRunId: TOKEN, passes: 0, disposition: "ended" },
  ] as const)(
    "$status claimed by $claimedByRunId at pass $passes reads $disposition",
    async ({ status, claimedByRunId, passes, disposition }) => {
      const mocked = mock<CodingStore>();
      mocked.getTask.mockResolvedValue(
        codingTaskRow({ status, claimedByRunId, presubmitFixPasses: passes }),
      );

      expect(
        await readHandOff(
          { runInTx: fakeRunInTx, store: mocked },
          { taskId: "t", token: TOKEN, fixPass: 0 },
        ),
      ).toBe(disposition);
    },
  );

  it("reads a missing row as moved, leaving nothing to clean up", async () => {
    const mocked = mock<CodingStore>();
    mocked.getTask.mockResolvedValue(undefined);

    expect(
      await readHandOff(
        { runInTx: fakeRunInTx, store: mocked },
        { taskId: "t", token: TOKEN, fixPass: 0 },
      ),
    ).toBe("moved");
  });
});
