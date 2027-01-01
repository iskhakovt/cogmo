import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { losingFirstRace } from "../../test/lost-race.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J, type LoopEnding, type SeededRun, stageRunHarness } from "../../test/stage-runs.js";
import { turns } from "../store/schema.js";
import { completeTurn } from "../turn/complete-turn.js";
import { stageCompletion } from "./end-stage-turn.js";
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

/** A run whose turn has looped to its end and is still open. */
async function looped(ending: LoopEnding = { kind: "replied" }) {
  const run = await h.seedRun();
  const turnId = await h.openTurnOf(run, J);
  await h.runLoop(run, turnId, ending);
  return { run, turnId };
}

const turnStatus = async () => (await db.select().from(turns))[0]?.status;

describe("a pipeline turn's Complete", () => {
  it("moves the run to ended on a reply", async () => {
    const { run, turnId } = await looped();

    expect(await h.complete(run, turnId)).toMatchObject({
      kind: "completed",
      asker: { kind: "ended" },
    });

    expect(await turnStatus()).toBe("completed");
    const { status, stagePhase, stageCheckpoint } = await h.readRun(run);
    expect({ status, stagePhase, stageCheckpoint }).toEqual({
      status: "running",
      stagePhase: "ended",
      stageCheckpoint: { kind: "ended", stageIndex: 0, iteration: 0, turnId },
    });
  });

  it.each<[LoopEnding, string, string | null]>([
    [{ kind: "truncated" }, "turn_truncated", null],
    [{ kind: "degraded", reason: "refusal" }, "turn_degraded", "refusal"],
  ])("fails the run in phase turn, its turn completed, on %o", async (ending, reason, detail) => {
    const { run, turnId } = await looped(ending);
    const before = await h.readRun(run);

    expect(await h.complete(run, turnId)).toMatchObject({
      kind: "completed",
      asker: { kind: "failed" },
    });

    expect(await turnStatus()).toBe("completed");
    expect(await h.readRun(run)).toEqual({
      ...before,
      status: "failed",
      failureReason: reason,
      failureDetail: detail,
    });
  });

  describe("replayed after its commit", () => {
    async function completed(ending?: LoopEnding) {
      const { run, turnId } = await looped(ending);
      await h.complete(run, turnId);
      return { run, turnId };
    }
    const replayed = async (run: SeededRun, turnId: string) => {
      const before = await h.rows();
      const again = await h.complete(run, turnId);
      expect(await h.rows()).toEqual(before);
      assertKind(again, "already_completed");
      return again.asker;
    };

    it("reads ended back, the run cancelled since too", async () => {
      const { run, turnId } = await completed();
      expect(await replayed(run, turnId)).toEqual({ kind: "ended" });
      await cancelRun(run);
      expect(await replayed(run, turnId)).toEqual({ kind: "ended" });
    });

    it.each<LoopEnding>([{ kind: "truncated" }, { kind: "degraded", reason: "refusal" }])(
      "reads its failure of the run back on $kind",
      async (ending) => {
        const { run, turnId } = await completed(ending);
        expect(await replayed(run, turnId)).toEqual({ kind: "failed" });
      },
    );

    it("reads run_moved once the run advanced", async () => {
      const { run, turnId } = await completed();
      await h.finish(run);
      expect(await replayed(run, turnId)).toEqual({ kind: "run_moved" });
    });
  });

  it("completes the turn and leaves a run ended under it", async () => {
    const { run, turnId } = await looped();
    await cancelRun(run);
    const before = await h.readRun(run);

    expect(await h.complete(run, turnId)).toMatchObject({
      kind: "completed",
      asker: { kind: "run_moved" },
    });
    expect(await turnStatus()).toBe("completed");
    expect(await h.readRun(run)).toEqual(before);
    expect(await h.complete(run, turnId)).toMatchObject({ asker: { kind: "run_moved" } });
  });

  it("leaves another run of the conversation, whose checkpoint names another turn", async () => {
    const { run, turnId } = await looped();
    const [row] = await db.select().from(pipelineRuns);
    const { id: _, ...copy } = expectDefined(row, "run");
    const other = {
      kind: "turn" as const,
      stageIndex: 0,
      iteration: 0,
      turnId: "01936f3e-1f4a-7c3b-9a2d-4e5f6a7b8c9d",
    };
    await db.insert(pipelineRuns).values({ ...copy, stageCheckpoint: other });

    await h.complete(run, turnId);

    const phases = (await h.rows()).runs.map(({ stageCheckpoint }) => stageCheckpoint?.kind);
    expect(phases).toEqual(["ended", "turn"]);
  });

  it.each<LoopEnding>([{ kind: "replied" }, { kind: "truncated" }])(
    "commits the run with the turn on $kind: a failed run write completes neither",
    async (ending) => {
      const { run, turnId } = await looped(ending);
      const terminated = async () => {
        throw new Error("connection terminated");
      };
      const stageRuns = Object.assign(new DrizzleStageRunStore(), {
        endStageTurn: terminated,
        failStageRun: terminated,
      });
      await expect(
        completeWith({ onCompleted: stageCompletion({ stageRuns }) }, run, turnId),
      ).rejects.toThrow("connection terminated");
      expect(await turnStatus()).toBe("open");
      expect(await h.readRun(run)).toMatchObject({ status: "running", stagePhase: "turn" });
    },
  );

  it("leaves the run cancelled between its first run and its retry", async () => {
    const { run, turnId } = await looped();
    let wrote = false;
    const store = new DrizzleStageRunStore();
    const stageRuns = Object.assign(new DrizzleStageRunStore(), {
      endStageTurn: async (...args: Parameters<typeof store.endStageTurn>) => {
        await store.endStageTurn(...args);
        wrote = true;
      },
    });
    const runInTx = losingFirstRace(tx, { loses: () => wrote, meanwhile: () => cancelRun(run) });

    const completed = await completeWith(
      { onCompleted: stageCompletion({ stageRuns }), runInTx },
      run,
      turnId,
    );

    expect(completed._unsafeUnwrap()).toMatchObject({ asker: { kind: "run_moved" } });
    expect(await h.readRun(run)).toMatchObject({ status: "cancelled", stagePhase: "turn" });
  });
});

function completeWith(
  over: Partial<Parameters<typeof completeTurn>[0]>,
  run: SeededRun,
  turnId: string,
) {
  return completeTurn(
    { ...h.deps, ...over },
    {
      conversationId: run.conversationId,
      turnId,
      reply: () => ({
        ...run.stamp,
        lastInboundMessageId: turnId,
        lastMessageOutputTokens: 1,
        messages: [{ role: "assistant", content: "reply" }],
      }),
      deliveries: { ownerWorkflowId: "stage", rows: [] },
    },
  );
}
