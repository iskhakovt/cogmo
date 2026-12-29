import { err } from "neverthrow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { handoverWork } from "../../test/handover-work.js";
import { handoverAfter } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { codingTasks } from "../coding/store/schema.js";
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
beforeEach(async () => work.seedEveryKind(await seedConversation(tx)));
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
  "skill-draft",
];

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
      "skill-draft": 1,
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
      "skill-draft": 1,
      "pipeline-stage-runner": 1,
    });

    const ids = (await work.h.owed()).map(({ id }) => id ?? "");
    const owes = (prefix: string) => ids.filter((id) => id.startsWith(prefix));
    // The two chat turns' and the restarted stage turn's.
    expect(owes("turn-settled-")).toHaveLength(3);
    expect(owes("cooldown-lapse-armed-")).toHaveLength(1);
    expect(owes("pipeline-gate-pending-")).toEqual([expect.stringMatching(/:w2$/)]);
    expect(owes("skill-draft-wake-")).toEqual([
      expect.stringMatching(new RegExp(`-handover-${next}$`)),
    ]);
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

  it.each(
    STEPS.flatMap((name) => (["done", "superseded"] as const).map((status) => ({ name, status }))),
  )("$name writes and sends nothing once the handover is $status", async ({ name, status }) => {
    const handoverId = await work.handoverRow(status);
    const before = await snapshot();

    expect((await runStep(name, handoverId))._unsafeUnwrapErr()).toBe(status);

    expect(await snapshot()).toEqual(before);
    expect(work.dispatcher.emit).not.toHaveBeenCalled();
    expect(work.dispatcher.startRun).not.toHaveBeenCalled();
    expect(work.sandbox.deleteByTaskId).not.toHaveBeenCalled();
  });
});
