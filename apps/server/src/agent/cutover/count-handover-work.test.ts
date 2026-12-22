import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { handoverWork } from "../../test/handover-work.js";
import { rebuildAt } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { countHandoverWork } from "./count-handover-work.js";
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

const countAt = (createdAt: Date) =>
  tx((trx) =>
    countHandoverWork(
      trx,
      { ...work.stepsDeps, codingStore: work.codingStore },
      rebuildAt(createdAt),
    ),
  );
const soon = () => new Date(Date.now() + 60_000);

describe("countHandoverWork", () => {
  it("counts under each step's name, in the steps' order", async () => {
    const fence = { runInTx: tx, check: async () => undefined };
    expect((await countAt(soon())).map(({ step }) => step)).toEqual(
      handoverSteps(work.stepsDeps, fence).map(({ name }) => name),
    );
  });

  it("counts what each step finds, less the settlements the held turns will owe, and owes nothing", async () => {
    expect(Object.fromEntries((await countAt(soon())).map((c) => [c.step, c.count]))).toEqual({
      "held-turn": 1,
      "turn-settlement": 1,
      "idle-timer": 1,
      "debounce-router": 2,
      "cooldown-lapse": 1,
      "scheduled-task-fire": 1,
      "pipeline-gate-waiter": 1,
      "coding-task": 2,
      "pipeline-stage-runner": 1,
    });
    expect(work.dispatcher.emit).not.toHaveBeenCalled();
    expect(await db.select().from(owedEvents)).toEqual([]);
  });

  it("counts nothing created since the handover", async () => {
    const counts = await countAt(new Date("2026-01-01T00:00:00Z"));
    expect(counts.map(({ count }) => count)).toEqual(counts.map(() => 0));
  });
});
