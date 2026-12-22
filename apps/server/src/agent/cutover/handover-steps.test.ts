import { err } from "neverthrow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { handoverWork } from "../../test/handover-work.js";
import { handoverAfter } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J } from "../../test/stage-runs.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { codingTasks } from "../coding/store/schema.js";
import { GATHER, PLAN_GATE, validPipelineDefinition } from "../pipeline/test-fixtures.js";
import { conversations, orchestrationCutovers, scheduledTaskFires } from "../store/schema.js";
import type { Handover } from "./handover.js";
import { behindHandoverFence } from "./handover-fence.js";
import { handoverSteps } from "./handover-steps.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let work: ReturnType<typeof handoverWork>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  work = handoverWork(db, tx);
});
beforeEach(seedEveryKind);
afterEach(() => truncateAll(db));
afterAll(() => close());

const STEPS = [
  "held-turn",
  "turn-settlement",
  "idle-timer",
  "debounce-router",
  "cooldown-lapse",
  "scheduled-task-fire",
  "pipeline-gate-waiter",
  "coding-task",
  "pipeline-stage-runner",
];

/** One item for every step, each in a conversation of its own. */
async function seedEveryKind(): Promise<void> {
  const conv = await seedConversation(tx);
  const { agentStore, codingStore, h } = work;
  await work.heldTurn(conv);

  const failed = await work.sibling(conv);
  const { executionKey } = await work.heldTurn(failed);
  await h.fail({ ...failed, cursor: NO_CURSOR }, executionKey, "internal");
  await db.delete(owedEvents);

  const answered = await work.sibling(conv);
  await tx((trx) =>
    agentStore.insertMessage(trx, {
      conversationId: answered.conversationId,
      role: "assistant",
      content: "reply",
      lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
      firstInboundMessageId: null,
      ...answered.stamp,
    }),
  );
  await work.owedFire(conv, new Date("2026-12-08T09:00:00Z"));

  const start = async (stage: typeof GATHER) =>
    h.startRun(await work.sibling(conv), stage, validPipelineDefinition(), null);
  const parked = await start(PLAN_GATE);
  await tx((trx) => h.deps.runStore.parkAtGate(trx, parked.cursor));
  await h.openTurnOf(await start(GATHER), J);

  const repo = await tx((trx) =>
    codingStore.insertRepo(trx, {
      name: "repo",
      localPath: "/repo",
      defaultBranch: "main",
      remoteUrl: "git@github.com:user/repo.git",
      devcontainer: null,
      allowedBackends: ["claude"],
      verifyCommand: "true",
      taskTokenBudget: 1,
      taskWallTimeSeconds: 1,
      maxConcurrentTasks: 1,
    }),
  ).then(expectOk);
  const task = {
    repoId: repo.id,
    goal: "g",
    triggerSource: "user",
    backend: "claude",
  } as const;
  await tx((trx) => codingStore.insertTask(trx, task));
  const { id } = await tx((trx) => codingStore.insertTask(trx, task));
  await tx((trx) => codingStore.transitionTaskStatus(trx, id, "queued", "planning"));
}

/** A fail names no cursor: only its conversation is read. */
const NO_CURSOR = { runId: "", stageIndex: 0, iteration: 0 };

/** Every row a step may write. */
const snapshot = async () => ({
  ...(await work.h.rows()),
  conversations: await db.select().from(conversations).orderBy(conversations.id),
  inbound: await db.select().from(inboundMessages).orderBy(inboundMessages.id),
  owed: await db.select().from(owedEvents).orderBy(owedEvents.id),
  fires: await db.select().from(scheduledTaskFires).orderBy(scheduledTaskFires.id),
  tasks: await db.select().from(codingTasks).orderBy(codingTasks.id),
});

/** Run `name`'s step alone behind the fence of `handoverId`. */
function runStep(name: string, handoverId: string, runInTx = tx) {
  return behindHandoverFence({ runInTx, store: work.agentStore }, handoverId, (fence) =>
    expectDefined(
      handoverSteps(work.stepsDeps, fence).find((step) => step.name === name),
      name,
    ).rearm(handoverAfter(handoverId)),
  );
}

async function runAll(handover: Handover): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const name of STEPS) {
    counts[name] = (await runStep(name, handover.id))._unsafeUnwrap()._unsafeUnwrap();
  }
  return counts;
}

describe("handoverSteps", () => {
  it("runs held turns first and idle timers before inbounds", () => {
    const fence = { runInTx: tx, check: async () => undefined };
    expect(handoverSteps(work.stepsDeps, fence).map(({ name }) => name)).toEqual(STEPS);
  });

  it("re-arms each kind, the settlement of a turn it abandoned included", async () => {
    expect(await runAll(handoverAfter(await work.handoverRow("rearming")))).toEqual({
      "held-turn": 1,
      "turn-settlement": 2,
      "idle-timer": 1,
      "debounce-router": 2,
      "cooldown-lapse": 1,
      "scheduled-task-fire": 1,
      "pipeline-gate-waiter": 1,
      "coding-task": 2,
      "pipeline-stage-runner": 1,
    });
  });

  it("run again, find no held turn, move the gate once more and owe nothing else", async () => {
    const handover = handoverAfter(await work.handoverRow("rearming"));
    await runAll(handover);
    const { runs: _runs, owed, ...before } = await snapshot();

    expect(await runAll(handover)).toMatchObject({ "held-turn": 0, "pipeline-gate-waiter": 1 });

    const { runs: _again, owed: owedAgain, ...after } = await snapshot();
    expect(after).toEqual(before);
    const ids = owed.map(({ eventId }) => eventId);
    const added = owedAgain.map(({ eventId }) => eventId).filter((id) => !ids.includes(id));
    expect(added).toEqual([expect.stringMatching(/^pipeline-gate-pending-.*:w2$/)]);
  });

  it("re-arm everything again after a second loss, under the next handover", async () => {
    const first = await work.handoverRow("rearming");
    await runAll(handoverAfter(first));
    // The first handover's events were published, and the namespace went with them.
    await db.delete(owedEvents);
    await db.delete(orchestrationCutovers);
    const next = await work.handoverRow("rearming");

    // No turn is held any more; the restarted stage's turn is one more to
    // settle, and the `planning` task was failed by the first handover.
    expect(await runAll(handoverAfter(next))).toEqual({
      "held-turn": 0,
      "turn-settlement": 3,
      "idle-timer": 1,
      "debounce-router": 2,
      "cooldown-lapse": 1,
      "scheduled-task-fire": 1,
      "pipeline-gate-waiter": 1,
      "coding-task": 1,
      "pipeline-stage-runner": 1,
    });

    const ids = (await work.h.owed()).map(({ id }) => id ?? "");
    const owes = (prefix: string) => ids.filter((id) => id.startsWith(prefix));
    // The two chat turns' and the restarted stage turn's.
    expect(owes("turn-settled-")).toHaveLength(3);
    expect(owes("cooldown-lapse-armed-")).toHaveLength(1);
    expect(owes("pipeline-gate-pending-")).toEqual([expect.stringMatching(/:w2$/)]);
    expect(owes("pipeline-stage-due-")).toEqual([
      expect.stringMatching(new RegExp(`:handover-${next}$`)),
    ]);
  });

  it.each(["idle-timer", "debounce-router", "coding-task"])(
    "%s sends nothing when the handover ends between its list and its first send",
    async (name) => {
      const handoverId = await work.handoverRow("rearming");
      let listed = false;
      const endAfterList: Transactor = async (cb) => {
        const read = await tx(cb);
        if (!listed) await db.update(orchestrationCutovers).set({ status: "done" });
        listed = true;
        return read;
      };

      expect(await runStep(name, handoverId, endAfterList)).toEqual(err("done"));

      expect(work.dispatcher.emit).not.toHaveBeenCalled();
      expect(work.dispatcher.startRun).not.toHaveBeenCalled();
    },
  );

  it.each(STEPS)("%s writes and sends nothing once the handover is done", async (name) => {
    const handoverId = await work.handoverRow("done");
    const before = await snapshot();

    expect((await runStep(name, handoverId))._unsafeUnwrapErr()).toBe("done");

    expect(await snapshot()).toEqual(before);
    expect(work.dispatcher.emit).not.toHaveBeenCalled();
    expect(work.dispatcher.startRun).not.toHaveBeenCalled();
    expect(work.sandbox.deleteByTaskId).not.toHaveBeenCalled();
  });
});
