import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { startNextGateWaiter } from "./start-next-gate-waiter.js";
import {
  DrizzlePipelineRunStore,
  DrizzlePipelineStore,
  type StagePosition,
} from "./store/index.js";
import { GATHER, PLAN_GATE, validPipelineDefinition } from "./test-fixtures.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const runStore = new DrizzlePipelineRunStore();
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

async function openRun(stage: StagePosition) {
  const { userId, conversationId } = await seedConversation(tx);
  const definition = await tx((trx) =>
    new DrizzlePipelineStore().insertDefinition(trx, {
      userId,
      name: "issue-to-pr",
      sourceText: "source",
      compiled: validPipelineDefinition(),
    }),
  );
  return tx((trx) =>
    runStore.createRun(trx, {
      definitionId: definition.id,
      conversationId,
      stage,
      originTurnId: null,
    }),
  );
}

async function parkedRun() {
  const run = await openRun(PLAN_GATE);
  await tx((trx) => runStore.parkAtGate(trx, { runId: run.id, stageIndex: 1, iteration: 0 }));
  return run;
}

const start = (runId: string, waiter: number) =>
  startNextGateWaiter(
    { runInTx: tx, runStore, owedEvents },
    { runId, stageIndex: PLAN_GATE.index, iteration: 0, waiter },
  );

async function owed() {
  const rows = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return rows.map((due) => {
    assertKind(due, "parsed");
    return due.row;
  });
}

describe("startNextGateWaiter", () => {
  it("owes the next waiter's gate.pending, with the gate's full timeout and reminders", async () => {
    const run = await parkedRun();

    expect(await start(run.id, 0)).toEqual({ kind: "moved", waiter: 1 });

    const gateKey = `${run.id}:1:0`;
    expect(await owed()).toEqual([
      expect.objectContaining({
        eventId: `pipeline-gate-pending-${gateKey}:w1`,
        event: {
          name: "pipeline/gate.pending",
          data: {
            runId: run.id,
            gateKey,
            waiter: 1,
            conversationId: run.conversationId,
            timeoutMs: 3 * 86_400_000,
            onTimeout: { kind: "remind", maxReminders: 3, finalAction: "abort" },
          },
        },
      }),
    ]);
  });

  it("starts the waiter after the one it is given", async () => {
    const run = await parkedRun();

    await start(run.id, 0);
    expect(await start(run.id, 1)).toEqual({ kind: "moved", waiter: 2 });
    expect((await owed()).map((row) => row.eventId)).toEqual([
      `pipeline-gate-pending-${run.id}:1:0:w1`,
      `pipeline-gate-pending-${run.id}:1:0:w2`,
    ]);
  });

  it("starts one waiter from any number of calls that name the same one", async () => {
    const run = await parkedRun();

    expect(await start(run.id, 0)).toEqual({ kind: "moved", waiter: 1 });
    expect(await start(run.id, 0)).toEqual({ kind: "superseded", waiter: 1 });
    expect(await owed()).toHaveLength(1);
  });

  it("owes nothing for a run that isn't parked or doesn't exist", async () => {
    const run = await openRun(GATHER);

    expect(await start(run.id, 0)).toEqual({ kind: "not_parked", status: "running" });
    expect(await start(randomUUID(), 0)).toEqual({ kind: "not_found" });
    expect(await owed()).toEqual([]);
  });

  it("moves nothing when the event can't be recorded", async () => {
    const run = await parkedRun();
    const failing = {
      record: async () => {
        throw new Error("connection terminated");
      },
    };

    await expect(
      startNextGateWaiter(
        { runInTx: tx, runStore, owedEvents: failing },
        { runId: run.id, stageIndex: PLAN_GATE.index, iteration: 0, waiter: 0 },
      ),
    ).rejects.toThrow("connection terminated");
    expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
      stageCheckpoint: { waiter: 0 },
    });
  });
});
