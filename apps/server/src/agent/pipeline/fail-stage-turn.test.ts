import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import { losingFirstRace } from "../../test/lost-race.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J, type SeededRun, stageRunHarness } from "../../test/stage-runs.js";
import { turnFailureKind, turns } from "../store/schema.js";
import { failTurn } from "../turn/fail-turn.js";
import { pipelineRuns } from "./store/schema.js";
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

async function cancelRun(run: SeededRun): Promise<void> {
  await db
    .update(pipelineRuns)
    .set({ status: "cancelled", failureReason: "cancelled_by_user" })
    .where(eq(pipelineRuns.id, run.cursor.runId));
}

const turnStatus = async () => (await db.select().from(turns))[0]?.status;

async function held() {
  const run = await h.seedRun();
  return { run, turnId: await h.openTurnOf(run, J) };
}

describe("a pipeline turn's Fail", () => {
  it.each(turnFailureKind.enumValues.filter((k) => k !== "released" && k !== "rows_deleted"))(
    "%s fails the run with the turn, and reads both back",
    async (kind) => {
      const { run, turnId } = await held();
      const verdict = {
        kind: "failed",
        turnId,
        stageRun: { kind: "failed", runId: run.cursor.runId },
      };

      expect(await h.fail(run, J, kind)).toEqual(verdict);

      expect(await turnStatus()).toBe("failed");
      const failed = await h.readRun(run);
      expect(failed).toMatchObject({
        status: "failed",
        failureReason: "stage_error",
        failureDetail: kind,
        stagePhase: "turn",
        stageCheckpoint: { turnId },
      });
      expect(await h.fail(run, J, kind)).toEqual(verdict);
      expect(await h.readRun(run)).toEqual(failed);
    },
  );

  it("fails a paused turn's run", async () => {
    const { run, turnId } = await held();
    const agentStore = h.deps.turnStore;
    await tx(async (trx) =>
      agentStore.pauseTurn(
        trx,
        expectDefined(await agentStore.lockConversationForTurn(trx, run.conversationId), "lock"),
        turnId,
        { reason: "provider_unavailable", generation: 1 },
      ),
    );
    expect(await h.fail(run, J, "operator")).toMatchObject({ stageRun: { kind: "failed" } });
    expect((await h.readRun(run)).status).toBe("failed");
  });

  it("leaves a run cancelled under the turn, on its replay too", async () => {
    const { run, turnId } = await held();
    await cancelRun(run);
    const before = await h.readRun(run);
    const left = { kind: "failed", turnId, stageRun: { kind: "left" } };

    expect(await h.fail(run, J)).toEqual(left);
    expect(await h.fail(run, J)).toEqual(left);

    expect(await turnStatus()).toBe("failed");
    expect(await h.readRun(run)).toEqual(before);
  });

  it("leaves a run whose stage the turn ended", async () => {
    const run = await h.seedState("ended of J");
    const before = await h.rows();
    expect(await h.fail(run, J)).toMatchObject({ kind: "settled", status: "completed" });
    expect(await h.rows()).toEqual(before);
  });

  it("fails a run whose checkpoint doesn't decode", async () => {
    const { run } = await held();
    await db
      .update(pipelineRuns)
      .set({
        stageCheckpoint: sql`${pipelineRuns.stageCheckpoint} || '{"unknown": true}'::jsonb`,
      })
      .where(eq(pipelineRuns.id, run.cursor.runId));
    await expect(h.readRun(run)).rejects.toThrow();

    expect(await h.fail(run, J)).toMatchObject({ stageRun: { kind: "failed" } });
    expect(await h.fail(run, J)).toMatchObject({ stageRun: { kind: "failed" } });
  });

  it("commits the run with the turn: a failed run write fails neither", async () => {
    const { run } = await held();
    const stageRuns = Object.assign(new DrizzleStageRunStore(), {
      failStageRun: async () => {
        throw new Error("connection terminated");
      },
    });
    await expect(failWith({ stageRuns }, run)).rejects.toThrow("connection terminated");
    expect(await turnStatus()).toBe("open");
    expect((await h.readRun(run)).status).toBe("running");
  });

  it("leaves the run cancelled between its first run and its retry", async () => {
    const { run } = await held();
    let wrote = false;
    const store = new DrizzleStageRunStore();
    const stageRuns = Object.assign(new DrizzleStageRunStore(), {
      failStageRun: async (...args: Parameters<typeof store.failStageRun>) => {
        await store.failStageRun(...args);
        wrote = true;
      },
    });
    const runInTx = losingFirstRace(tx, { loses: () => wrote, meanwhile: () => cancelRun(run) });

    const failed = await failWith({ stageRuns, runInTx }, run);

    expect(failed._unsafeUnwrap()).toMatchObject({ stageRun: { kind: "left" } });
    expect((await h.readRun(run)).status).toBe("cancelled");
  });
});

function failWith(over: Partial<Parameters<typeof failTurn>[0]>, run: SeededRun) {
  return failTurn(
    { ...h.deps, ...over },
    {
      conversationId: run.conversationId,
      executionKey: J.workflowId,
      kind: "internal",
      writeKey: "k",
    },
  );
}
