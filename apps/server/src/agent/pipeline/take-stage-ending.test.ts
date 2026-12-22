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
import { type StageJob, stageOwner, type TakeStageEndingVerdict } from "./stage-activities.js";
import { DrizzleStageRunStore } from "./store/stage-runs.js";
import { takeStageEnding } from "./take-stage-ending.js";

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

const take = (run: SeededRun, job: StageJob, from: StageJob) =>
  takeStageEnding(h.deps, { ...run.cursor, job, from: stageOwner(from) });

const ownerOf = async (run: SeededRun) => {
  const checkpoint = (await h.readRun(run)).stageCheckpoint;
  return checkpoint !== null && "owner" in checkpoint ? checkpoint.owner : null;
};

const ownsEnding: ReadonlySet<StageState> = new Set([
  "ended of J",
  "truncated of J",
  "extracted of J",
]);
const TAKES: ReadonlySet<StageState> = new Set(["ended of O", "extracted of O"]);

describe("takeStageEnding", () => {
  it.each([...TAKES])("takes a run %s, changing its owner alone", async (state) => {
    const run = await h.seedState(state);
    const before = await h.readRun(run);

    expect(await take(run, J, O)).toEqual({ kind: "taken" });

    expect(await h.readRun(run)).toEqual({
      ...before,
      stageCheckpoint: { ...before.stageCheckpoint, owner: stageOwner(J) },
    });
  });

  it.each(STAGE_STATES.filter((state) => !TAKES.has(state)))(
    "leaves a run %s as it is",
    async (state) => {
      const run = await h.seedState(state);
      const before = await h.rows();

      const verdict = await take(run, J, O);

      expect(verdict).toEqual<TakeStageEndingVerdict>(
        ownsEnding.has(state)
          ? { kind: "taken" }
          : { kind: "stale", status: before.runs[0]?.status ?? null },
      );
      expect(await h.rows()).toEqual(before);
    },
  );

  it("lets one of two takeovers from the same owner win", async () => {
    const run = await h.seedState("ended of O");
    const rival = stageJob("rival");

    expect(await take(run, rival, O)).toEqual({ kind: "taken" });
    expect(await take(run, J, O)).toEqual({ kind: "stale", status: "running" });

    expect(await ownerOf(run)).toBe(stageOwner(rival));
  });

  it("takes from an earlier execution of its own workflow id", async () => {
    const run = await h.seedState("ended of J");
    const next = stageJob("asking", 2);
    expect(await take(run, next, J)).toEqual({ kind: "taken" });
    expect(await ownerOf(run)).toBe(stageOwner(next));
  });

  it("takes nothing back when an old attempt is released after a later takeover", async () => {
    const run = await h.seedState("ended of O");
    await take(run, J, O);
    const later = stageJob("later");
    await take(run, later, J);

    expect(await take(run, J, O)).toEqual({ kind: "stale", status: "running" });
    expect(await ownerOf(run)).toBe(stageOwner(later));
  });

  it("reads stale when released after its job's exit failed the run", async () => {
    const run = await h.seedState("ended of O");
    await failStageRun(h.deps, {
      ...run.cursor,
      job: J,
      replacing: stageOwner(O),
      failure: { reason: "stage_error", detail: "take_internal" },
    });
    const before = await h.rows();

    expect(await take(run, J, O)).toEqual({ kind: "stale", status: "failed" });
    expect(await h.rows()).toEqual(before);
  });

  it("released after its lane report left the ending, leaves one a resume takes over", async () => {
    const run = await h.seedState("ended of O");
    const reported = await failStageRun(h.deps, {
      ...run.cursor,
      job: J,
      replacing: null,
      failure: { reason: "stage_error", detail: "report_terminated" },
    });
    expect(reported).toEqual({ kind: "left", at: "ending" });

    expect(await take(run, J, O)).toEqual({ kind: "taken" });
    expect(await take(run, stageJob("resume"), J)).toEqual({ kind: "taken" });
    expect(await ownerOf(run)).toBe(stageOwner(stageJob("resume")));
  });

  it("reads stale when a rival takes over between its first run and its retry", async () => {
    const run = await h.seedState("ended of O");
    const rival = stageJob("rival");
    let wrote = false;
    const store = new DrizzleStageRunStore();
    const stageRuns = Object.assign(new DrizzleStageRunStore(), {
      setEndingOwner: async (...args: Parameters<typeof store.setEndingOwner>) => {
        await store.setEndingOwner(...args);
        wrote = true;
      },
    });
    const runInTx = losingFirstRace(tx, {
      loses: () => wrote,
      meanwhile: async () => {
        await take(run, rival, O);
      },
    });

    const verdict = await takeStageEnding(
      { runInTx, stageRuns },
      { ...run.cursor, job: J, from: stageOwner(O) },
    );

    expect(verdict).toEqual({ kind: "stale", status: "running" });
    expect(await ownerOf(run)).toBe(stageOwner(rival));
  });
});
