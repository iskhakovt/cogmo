import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { handoverWork, type SeededConversation } from "../../test/handover-work.js";
import { rebuildAt } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { codingRepos } from "../coding/store/schema.js";
import { GATHER, PLAN_GATE, validPipelineDefinition } from "../pipeline/test-fixtures.js";
import { countHandoverWork } from "./count-handover-work.js";
import { handoverSteps } from "./handover-steps.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let work: ReturnType<typeof handoverWork>;
let conv: SeededConversation;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  work = handoverWork(db, tx);
});
beforeEach(async () => {
  conv = await seedConversation(tx);
  await work.seedEveryKind(conv);
});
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
/** On top of {@link work}.seedEveryKind's items, as many as give each step a count of its own. */
async function seedUnevenly(conv: SeededConversation): Promise<void> {
  const { h, agentStore, codingStore } = work;
  const times = async (
    n: number,
    seed: (conv: SeededConversation, i: number) => Promise<unknown>,
  ) => {
    for (let i = 0; i < n; i++) await seed(await work.sibling(conv), i);
  };
  await times(1, work.heldTurn);
  await times(2, async (at, i) => {
    await work.waitingRow(at);
    await work.writeCooldown(at, {
      lastErroredAt: new Date().toISOString(),
      cooldownSeconds: 60,
      consecutiveFailures: 1,
      writeKey: `turn-failed:w-${i}`,
    });
  });
  await times(5, ({ conversationId, stamp }) =>
    tx((trx) =>
      agentStore.insertMessage(trx, {
        conversationId,
        role: "assistant",
        content: "reply",
        lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
        firstInboundMessageId: null,
        ...stamp,
      }),
    ),
  );
  await times(6, (at) => work.owedFire(at, new Date("2026-12-08T09:00:00Z")));
  await times(7, async (at) => {
    const { cursor } = await h.startRun(at, PLAN_GATE, validPipelineDefinition(), null);
    await tx((trx) => h.deps.runStore.parkAtGate(trx, cursor));
  });
  await times(8, (at) => h.startRun(at, GATHER, validPipelineDefinition(), null));
  const [repo] = await db.select({ id: codingRepos.id }).from(codingRepos);
  const repoId = expectDefined(repo, "repo").id;
  await times(8, () =>
    tx((trx) =>
      codingStore.insertTask(trx, { repoId, goal: "g", triggerSource: "user", backend: "claude" }),
    ),
  );
}

const soon = () => new Date(Date.now() + 60_000);

describe("countHandoverWork", () => {
  it("counts under each step's name, in the steps' order", async () => {
    const fence = { runInTx: tx, check: async () => undefined };
    expect((await countAt(soon())).map(({ step }) => step)).toEqual(
      handoverSteps(work.stepsDeps, fence).map(({ name }) => name),
    );
  });

  it("counts what each step finds, less the settlements the held turns will owe, and owes nothing", async () => {
    await seedUnevenly(conv);

    expect(Object.fromEntries((await countAt(soon())).map((c) => [c.step, c.count]))).toEqual({
      "held-turn": 2,
      "turn-settlement": 1,
      "idle-timer": 6,
      "debounce-router": 5,
      "cooldown-lapse": 3,
      "scheduled-task-fire": 7,
      "pipeline-gate-waiter": 8,
      "coding-task": 10,
      "skill-draft": 1,
      "pipeline-stage-runner": 9,
    });
    expect(work.dispatcher.emit).not.toHaveBeenCalled();
    expect(await db.select().from(owedEvents)).toEqual([]);
  });

  it("counts nothing created since the handover", async () => {
    const counts = await countAt(new Date("2026-01-01T00:00:00Z"));
    expect(counts.map(({ count }) => count)).toEqual(counts.map(() => 0));
  });
});
