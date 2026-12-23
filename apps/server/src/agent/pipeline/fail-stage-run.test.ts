import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { losingFirstRace } from "../../test/lost-race.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  J,
  O,
  type SeededRun,
  STAGE_STATES,
  type StageState,
  stageRunHarness,
} from "../../test/stage-runs.js";
import { failStageRun } from "./fail-stage-run.js";
import type { FailStageRunVerdict, StageRunFailure } from "./stage-activities.js";
import { DrizzleStageRunStore } from "./store/stage-runs.js";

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

const FAILURE: StageRunFailure = { reason: "stage_error", detail: "report_terminated" };

const fail = (run: SeededRun, job: string) =>
  failStageRun(h.deps, { ...run.cursor, workflowId: job, failure: FAILURE });

/** What J is answered; a state not here is `stale`. */
const VERDICTS: Partial<Record<StageState, FailStageRunVerdict>> = {
  none: { kind: "failed" },
  "turn of J": { kind: "own_turn" },
  "turn of O": { kind: "left", at: "turn" },
  ended: { kind: "failed" },
  parked: { kind: "left", at: "parked" },
  "failed in none": { kind: "already_failed" },
  "failed with its turn": { kind: "already_failed" },
  "failed on a degraded turn": { kind: "already_failed" },
  "failed on a truncated turn": { kind: "already_failed" },
  "failed on its artifact": { kind: "already_failed" },
  completed: { kind: "already_completed" },
};

describe("failStageRun", () => {
  it.each(STAGE_STATES)("settles a run %s", async (state) => {
    const run = await h.seedState(state);
    const before = await h.rows();

    const verdict = await fail(run, J);

    expect(verdict).toEqual(
      VERDICTS[state] ?? { kind: "stale", status: before.runs[0]?.status ?? null },
    );
    const [held] = before.runs;
    expect(await h.rows()).toEqual(
      verdict.kind === "failed"
        ? {
            ...before,
            runs: [
              {
                ...held,
                status: "failed",
                failureReason: "stage_error",
                failureDetail: "report_terminated",
              },
            ],
          }
        : before,
    );
  });

  it.each([
    ["nothing opened since", async () => undefined],
    [
      "the new job's turn completed",
      async (run: SeededRun) => {
        await h.end(run, O);
      },
    ],
  ])("leaves a restarted run to its new job, with %s", async (_name, since) => {
    const { run } = await h.restarted(J);
    await since(run);
    const before = await h.rows();

    expect(await fail(run, J)).toEqual({ kind: "left", at: "spent" });
    expect(await h.rows()).toEqual(before);
  });

  it("fails an ended run for a resumed job, which opened no turn", async () => {
    expect(await fail(await h.ended(), O)).toEqual({ kind: "failed" });
  });

  it("keeps its first failure on a retry after its commit", async () => {
    const run = await h.seedRun();
    await fail(run, J);
    const before = await h.rows();
    expect(
      await failStageRun(h.deps, {
        ...run.cursor,
        workflowId: J,
        failure: { reason: "stage_error", detail: "cancelled" },
      }),
    ).toEqual({ kind: "already_failed" });
    expect(await h.rows()).toEqual(before);
  });

  it("leaves the turn another job opened between its first run and its retry", async () => {
    const run = await h.seedRun();
    let wrote = false;
    const store = new DrizzleStageRunStore();
    const stageRuns = Object.assign(new DrizzleStageRunStore(), {
      failStageRun: async (...args: Parameters<typeof store.failStageRun>) => {
        await store.failStageRun(...args);
        wrote = true;
      },
    });
    const runInTx = losingFirstRace(tx, {
      loses: () => wrote,
      meanwhile: async () => {
        await h.openTurnOf(run, O);
      },
    });

    const verdict = await failStageRun(
      { ...h.deps, runInTx, stageRuns },
      { ...run.cursor, workflowId: J, failure: FAILURE },
    );

    expect(verdict).toEqual({ kind: "left", at: "turn" });
    expect((await h.readRun(run)).status).toBe("running");
  });
});
