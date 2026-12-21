import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { notifyPlanFinalized, parkPlan } from "./plan-gate-stage.js";
import type { PlanStreamHandle } from "./progress-stream.js";
import { type CodingTriggerSource, DrizzleCodingStore } from "./store/index.js";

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

const TOKEN = "coding-task-start-t@run-1";

function deps() {
  return {
    runInTx: tx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
  };
}

/** A task the run claimed and planned. */
async function plannedTask(triggerSource: CodingTriggerSource): Promise<string> {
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
        taskTokenBudget: 1000,
        taskWallTimeSeconds: 60,
        maxConcurrentTasks: 1,
      })
      .then(expectOk),
  );
  const task = await tx((trx) =>
    store.insertTask(trx, {
      repoId: repo.id,
      goal: "g",
      triggerSource,
      ...(triggerSource !== "user" && { triggerRef: "ref-1" }),
      backend: "claude",
    }),
  );
  await tx((trx) =>
    store.transitionTaskStatus(trx, task.id, "queued", "planning", { claim: TOKEN }),
  );
  await tx((trx) => store.setOwnedTaskFields(trx, task.id, TOKEN, { plan: "1. step" }));
  return task.id;
}

async function owedNames(): Promise<string[]> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 10 }));
  return due.flatMap((d) => (d.kind === "parsed" ? [d.row.eventId] : []));
}

describe("parkPlan", () => {
  it("parks a user's plan for the human tap, owing nothing", async () => {
    const taskId = await plannedTask("user");
    const d = deps();

    expect(expectOk(await parkPlan(d, { taskId, token: TOKEN }))).toEqual({ gate: "human_tap" });

    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("awaiting_approval");
    expect(row?.planApprovedAt).toBeNull();
    expect(await owedNames()).toEqual([]);
    expect(d.relay.wake).not.toHaveBeenCalled();
  });

  it("clears an automated task's gate in the park, owing plan-approved with it", async () => {
    const taskId = await plannedTask("evolution");
    const d = deps();

    expect(expectOk(await parkPlan(d, { taskId, token: TOKEN }))).toEqual({
      gate: "no_interactive_gate",
    });

    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("awaiting_approval");
    expect(row?.planApprovedAt).toBeInstanceOf(Date);
    expect(await owedNames()).toEqual([`plan-approved-${taskId}`]);
    expect(d.relay.wake).toHaveBeenCalledTimes(1);
  });

  it("returns the run's exit when another run holds the task, writing nothing", async () => {
    const taskId = await plannedTask("evolution");

    const exit = await parkPlan(deps(), { taskId, token: "other@run-2" });

    expect(exit._unsafeUnwrapErr()).toEqual({ kind: "left", via: "moved", status: "planning" });
    expect((await tx((trx) => store.getTask(trx, taskId)))?.planApprovedAt).toBeNull();
    expect(await owedNames()).toEqual([]);
  });

  it("returns ended for a task cancelled under the run", async () => {
    const taskId = await plannedTask("user");
    await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));

    const exit = await parkPlan(deps(), { taskId, token: TOKEN });

    expect(exit._unsafeUnwrapErr()).toEqual({ kind: "left", via: "ended", status: "cancelled" });
  });
});

describe("notifyPlanFinalized", () => {
  it("finalizes the stream with the row's plan and the gate's verdict", async () => {
    const taskId = await plannedTask("user");
    const finalize = vi.fn<PlanStreamHandle["finalize"]>().mockResolvedValue(undefined);

    await notifyPlanFinalized(
      {
        runInTx: tx,
        store,
        planStream: () => ({ appendText: vi.fn(), finalize, fail: vi.fn() }),
      },
      { taskId, autoApproved: true },
    );

    expect(finalize).toHaveBeenCalledWith("1. step", { autoApproved: true });
  });

  it("logs a failed delivery rather than throwing", async () => {
    const taskId = await plannedTask("user");

    await expect(
      notifyPlanFinalized(
        {
          runInTx: tx,
          store,
          planStream: () => ({
            appendText: vi.fn(),
            finalize: vi.fn().mockRejectedValue(new Error("telegram down")),
            fail: vi.fn(),
          }),
        },
        { taskId, autoApproved: false },
      ),
    ).resolves.toBeUndefined();
  });
});
