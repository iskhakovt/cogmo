import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  J,
  STAGE_STATES,
  type StageState,
  stageJob,
  stageRunHarness,
} from "../../test/stage-runs.js";
import type { AdvanceRunVerdict } from "./stage-activities.js";
import { GATHER, IMPLEMENT, PLAN_GATE } from "./test-fixtures.js";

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

const REPLAYS: Partial<Record<StageState, AdvanceRunVerdict>> = {
  "completed by J": { kind: "completed" },
  "at another cursor": { kind: "advanced" },
};

describe("advanceRun", () => {
  it("moves the run to the next stage, its artifact under the stage it is of", async () => {
    const run = await h.seedState("extracted of J");

    expect(await h.advance(run, J)).toEqual({ kind: "advanced" });

    expect(await h.readRun(run)).toMatchObject({
      status: "running",
      currentStage: PLAN_GATE.id,
      stageIndex: PLAN_GATE.index,
      iteration: 0,
      stagePhase: "none",
      stageCheckpoint: null,
      stageOutputs: { [GATHER.id]: { kind: "text", text: "the stage's reply" } },
    });
  });

  it("completes the run after its last stage, keeping the phase and an empty output out", async () => {
    const run = await h.seedRun(IMPLEMENT);
    await h.end(run, J);
    await h.extract(run, J);

    expect(await h.advance(run, J)).toEqual({ kind: "completed" });

    expect(await h.readRun(run)).toMatchObject({
      status: "completed",
      currentStage: IMPLEMENT.id,
      stagePhase: "extracted",
      stageOutputs: {},
    });
  });

  it.each(STAGE_STATES.filter((state) => state !== "extracted of J"))(
    "leaves a run %s as it is",
    async (state) => {
      const run = await h.seedState(state);
      const before = await h.rows();

      expect(await h.advance(run, J)).toEqual(
        REPLAYS[state] ?? { kind: "stale", status: before.runs[0]?.status ?? null },
      );
      expect(await h.rows()).toEqual(before);
    },
  );

  it("advances nothing for a later execution of the workflow id that hasn't taken over", async () => {
    const run = await h.seedState("extracted of J");
    const before = await h.rows();
    expect(await h.advance(run, stageJob("asking", 2))).toEqual({
      kind: "stale",
      status: "running",
    });
    expect(await h.rows()).toEqual(before);
  });
});
