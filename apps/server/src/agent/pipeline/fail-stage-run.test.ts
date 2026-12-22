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
  stageJob,
  stageRunHarness,
} from "../../test/stage-runs.js";
import { failStageRun } from "./fail-stage-run.js";
import {
  type FailStageRunArgs,
  type FailStageRunVerdict,
  type StageJob,
  type StageRunFailure,
  stageOwner,
} from "./stage-activities.js";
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

const fail = (run: SeededRun, job: StageJob | null, replacing: StageJob | null = null) =>
  failStageRun(h.deps, {
    ...run.cursor,
    job,
    replacing: replacing === null ? null : stageOwner(replacing),
    failure: FAILURE,
  });

/** What J, which started no takeover, is answered; a state not here is `stale`. */
const FOR_J: Partial<Record<StageState, FailStageRunVerdict>> = {
  none: { kind: "failed" },
  "turn of J": { kind: "own_turn" },
  "turn of O": { kind: "left", at: "turn" },
  "ended of J": { kind: "failed" },
  "truncated of J": { kind: "failed" },
  "extracted of J": { kind: "failed" },
  "ended of O": { kind: "left", at: "ending" },
  "extracted of O": { kind: "left", at: "ending" },
  parked: { kind: "left", at: "parked" },
  "failed in none": { kind: "already_failed" },
  "failed with J's turn": { kind: "already_failed" },
  "failed on J's artifact": { kind: "already_failed" },
  "failed on O's artifact": { kind: "already_failed" },
  "completed by J": { kind: "already_completed" },
};

/** The same for a child that never started. */
const FOR_NO_JOB: Partial<Record<StageState, FailStageRunVerdict>> = {
  ...FOR_J,
  "turn of J": { kind: "left", at: "turn" },
  "ended of J": { kind: "left", at: "ending" },
  "truncated of J": { kind: "left", at: "ending" },
  "extracted of J": { kind: "left", at: "ending" },
  "completed by J": { kind: "stale", status: "completed" },
};

describe("failStageRun", () => {
  describe.each<[string, StageJob | null, Partial<Record<StageState, FailStageRunVerdict>>]>([
    ["the job", J, FOR_J],
    ["a child that never started", null, FOR_NO_JOB],
  ])("for %s", (_who, job, verdicts) => {
    it.each(STAGE_STATES)("settles a run %s", async (state) => {
      const run = await h.seedState(state);
      const before = await h.rows();

      const verdict = await fail(run, job);

      expect(verdict).toEqual(
        verdicts[state] ?? { kind: "stale", status: before.runs[0]?.status ?? null },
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
  });

  it.each(["ended of O", "extracted of O"] as const)(
    "fails a run %s for the job that started taking it over",
    async (state) => {
      const run = await h.seedState(state);
      expect(await fail(run, J, O)).toEqual({ kind: "failed" });
      expect((await h.readRun(run)).status).toBe("failed");
    },
  );

  it("leaves a third job's ending, whichever owner the job started replacing", async () => {
    const run = await h.seedRun();
    await h.end(run, stageJob("third"));
    expect(await fail(run, J, O)).toEqual({ kind: "left", at: "ending" });
    expect((await h.readRun(run)).status).toBe("running");
  });

  it.each(["turn of J", "ended of J", "extracted of J"] as const)(
    "leaves a run %s for a failed later execution of its workflow id",
    async (state) => {
      const run = await h.seedState(state);
      const before = await h.rows();
      expect(await fail(run, stageJob("asking", 2))).toMatchObject({ kind: "left" });
      expect(await h.rows()).toEqual(before);
    },
  );

  it("keeps its first failure on a retry after its commit", async () => {
    const run = await h.seedRun();
    await fail(run, J);
    const before = await h.rows();
    const retry: FailStageRunArgs = {
      ...run.cursor,
      job: J,
      replacing: null,
      failure: { reason: "stage_error", detail: "cancelled" },
    };
    expect(await failStageRun(h.deps, retry)).toEqual({ kind: "already_failed" });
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
      { runInTx, stageRuns },
      { ...run.cursor, job: J, replacing: null, failure: FAILURE },
    );

    expect(verdict).toEqual({ kind: "left", at: "turn" });
    expect((await h.readRun(run)).status).toBe("running");
  });
});
