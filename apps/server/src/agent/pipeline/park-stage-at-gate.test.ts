import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { STAGE_STATES, stageRunHarness } from "../../test/stage-runs.js";
import { parkStageAtGate } from "./park-stage-at-gate.js";
import { PLAN_GATE } from "./test-fixtures.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let h: ReturnType<typeof stageRunHarness>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  h = stageRunHarness(db, tx);
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

describe("parkStageAtGate", () => {
  it("parks a run at a gate stage under waiter 0, and reads the park back", async () => {
    const run = await h.seedRun(PLAN_GATE);

    expect(await parkStageAtGate(h.deps, run.cursor)).toEqual({ kind: "parked" });

    const parked = await h.readRun(run);
    expect(parked).toMatchObject({
      status: "waiting_gate",
      stagePhase: "gate",
      stageCheckpoint: { kind: "gate", stageIndex: PLAN_GATE.index, iteration: 0, waiter: 0 },
    });
    expect(await parkStageAtGate(h.deps, run.cursor)).toEqual({ kind: "parked" });
    expect(await h.readRun(run)).toEqual(parked);
  });

  it("owes waiter 0's event in the park's transaction, and none on the park's replay", async () => {
    const run = await h.seedRun(PLAN_GATE);
    const gateKey = `${run.cursor.runId}:${PLAN_GATE.index}:0`;
    const pending = {
      id: `pipeline-gate-pending-${gateKey}:w0`,
      name: "pipeline/gate.pending",
      data: {
        runId: run.cursor.runId,
        gateKey,
        waiter: 0,
        conversationId: run.conversationId,
        timeoutMs: 3 * 86_400_000,
        onTimeout: { kind: "remind", maxReminders: 3, finalAction: "abort" },
      },
    };

    await parkStageAtGate(h.deps, run.cursor);
    expect(await h.owed()).toEqual([pending]);
    await parkStageAtGate(h.deps, run.cursor);
    expect(await h.owed()).toEqual([pending]);
  });

  it("parks no cursor whose turn is held, whatever its stage", async () => {
    const run = await h.seedState("turn of J");
    const before = await h.rows();
    expect(await tx((trx) => h.deps.runStore.parkAtGate(trx, run.cursor))).toMatchObject({
      kind: "stale",
    });
    expect(await h.rows()).toEqual(before);
  });

  it("keeps a later waiter's generation", async () => {
    const run = await h.seedState("parked");
    await tx((trx) => h.deps.runStore.nextGateWaiter(trx, { ...run.cursor, waiter: 0 }));
    const before = await h.readRun(run);
    expect(await parkStageAtGate(h.deps, run.cursor)).toEqual({ kind: "parked" });
    expect(await h.readRun(run)).toEqual(before);
  });

  it.each(STAGE_STATES)(
    "leaves a run %s, of an agentic stage or parked, as it is",
    async (state) => {
      const run = await h.seedState(state);
      const before = await h.rows();
      expect(await parkStageAtGate(h.deps, run.cursor)).toEqual(
        state === "parked"
          ? { kind: "parked" }
          : { kind: "stale", status: before.runs[0]?.status ?? null },
      );
      expect(await h.rows()).toEqual(before);
    },
  );
});
