import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  J,
  O,
  type SeededRun,
  STAGE_STATES,
  type StageState,
  stageRunHarness,
} from "../../test/stage-runs.js";
import { openPipelineTurn } from "../../test/turn-preparation.js";
import { loadStageRun } from "./load-stage-run.js";
import { type LoadStageRunVerdict, stageOwner } from "./stage-activities.js";
import { GATHER, IMPLEMENT, PLAN_GATE, validPipelineDefinition } from "./test-fixtures.js";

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

const load = (run: SeededRun) => loadStageRun(h.deps, run.cursor);

const FAILED: LoadStageRunVerdict = { kind: "failed" };
const AGENTIC: LoadStageRunVerdict = { kind: "agentic", originTurnId: null };
const REPLIED = { kind: "replied" } as const;

/** What each state reads as; one not here is `stale` with the run's status. */
const VERDICTS: Partial<Record<StageState, LoadStageRunVerdict>> = {
  none: AGENTIC,
  "turn of J": AGENTIC,
  "turn of O": AGENTIC,
  "ended of J": { kind: "ending", owner: stageOwner(J), ending: REPLIED },
  "ended of O": { kind: "ending", owner: stageOwner(O), ending: REPLIED },
  "truncated of J": { kind: "ending", owner: stageOwner(J), ending: { kind: "truncated" } },
  "extracted of J": { kind: "ending", owner: stageOwner(J), ending: { kind: "extracted" } },
  "extracted of O": { kind: "ending", owner: stageOwner(O), ending: { kind: "extracted" } },
  "failed in none": FAILED,
  "failed with J's turn": FAILED,
  "failed on J's artifact": FAILED,
  "failed on O's artifact": FAILED,
};

describe("loadStageRun", () => {
  it.each(STAGE_STATES)("reads a run %s", async (state) => {
    const run = await h.seedState(state);
    const before = await h.rows();
    expect(await load(run)).toEqual(
      VERDICTS[state] ?? { kind: "stale", status: before.runs[0]?.status ?? null },
    );
    expect(await h.rows()).toEqual(before);
  });

  it.each([
    { stage: GATHER, kind: "agentic" },
    { stage: PLAN_GATE, kind: "gate" },
  ])("names the turn that started a run at a stage of kind $kind", async ({ stage, kind }) => {
    const conv = await seedConversation(tx);
    const { id } = await openPipelineTurn(db, tx, conv.conversationId);
    const run = await h.startRun(conv, stage, validPipelineDefinition(), id);
    expect(await load(run)).toEqual({ kind, originTurnId: id });
  });

  it("refuses a stage of a kind no job runs", async () => {
    const definition = validPipelineDefinition();
    definition.stages[GATHER.index] = {
      ...expectDefined(definition.stages[GATHER.index], "stage"),
      kind: "wait",
    };
    expect(await load(await h.seedRun(GATHER, definition))).toEqual({
      kind: "invalid",
      reason: "unsupported_stage",
    });
  });

  it("refuses a stage the definition doesn't hold", async () => {
    const past = { id: "past-the-last", index: IMPLEMENT.index + 1 };
    expect(await load(await h.seedRun(past))).toEqual({ kind: "invalid", reason: "unknown_stage" });
  });
});
