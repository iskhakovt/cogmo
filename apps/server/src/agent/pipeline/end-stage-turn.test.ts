import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { assertKind } from "../../test/assertions.js";
import { losingFirstRace } from "../../test/lost-race.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J, O, type SeededRun, stageJob, stageRunHarness } from "../../test/stage-runs.js";
import { turns } from "../store/schema.js";
import { completeTurn } from "../turn/complete-turn.js";
import type { StageTurnEnding } from "./run-types.js";
import { stageOwner } from "./stage-activities.js";
import { pipelineRuns } from "./store/schema.js";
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

async function cancelRun(run: SeededRun): Promise<void> {
  await db
    .update(pipelineRuns)
    .set({ status: "cancelled", failureReason: "cancelled_by_user" })
    .where(eq(pipelineRuns.id, run.cursor.runId));
}

/** A run whose turn has looped to its end and is still open. */
async function looped(ending: Parameters<typeof h.runLoop>[2] = { kind: "replied" }) {
  const run = await h.seedRun();
  const turnId = await h.openTurnOf(run, J);
  await h.runLoop(run, turnId, ending);
  return { run, turnId };
}

const turnStatus = async () => (await db.select().from(turns))[0]?.status;

describe("a pipeline turn's Complete", () => {
  it.each<StageTurnEnding & Parameters<typeof h.runLoop>[2]>([
    { kind: "replied" },
    { kind: "truncated" },
    { kind: "degraded", reason: "refusal" },
  ])("moves the run to ended with the turn's last iteration: $kind", async (ending) => {
    const { run, turnId } = await looped(ending);

    const completed = await h.complete(run, turnId);

    expect(completed).toMatchObject({ kind: "completed", stage: { kind: "ended", ending } });
    expect(await turnStatus()).toBe("completed");
    expect(await h.readRun(run)).toMatchObject({
      status: "running",
      stagePhase: "ended",
      stageCheckpoint: {
        kind: "ended",
        stageIndex: 0,
        iteration: 0,
        owner: stageOwner(J),
        turnId,
        ending,
      },
    });
  });

  describe("replayed after its commit", () => {
    async function ended() {
      const { run, turnId } = await looped();
      await h.complete(run, turnId);
      return { run, turnId };
    }
    const replayed = async (run: SeededRun, turnId: string) => {
      const before = await h.rows();
      const again = await h.complete(run, turnId);
      expect(await h.rows()).toEqual(before);
      assertKind(again, "already_completed");
      return again.stage;
    };
    const REPLIED = { kind: "ended", ending: { kind: "replied" } };

    it("reads the ending back, whoever owns it", async () => {
      const { run, turnId } = await ended();
      expect(await replayed(run, turnId)).toEqual(REPLIED);
      await takeStageEnding(h.deps, { ...run.cursor, job: O, from: stageOwner(J) });
      expect(await replayed(run, turnId)).toEqual(REPLIED);
    });

    it("reads replied once the artifact is stored, and the run cancelled", async () => {
      const { run, turnId } = await ended();
      await h.extract(run, J);
      expect(await replayed(run, turnId)).toEqual(REPLIED);
      await cancelRun(run);
      expect(await replayed(run, turnId)).toEqual(REPLIED);
    });

    it("reads run_moved once the run advanced", async () => {
      const { run, turnId } = await ended();
      await h.extract(run, J);
      await h.advance(run, J);
      expect(await replayed(run, turnId)).toEqual({ kind: "run_moved" });
    });
  });

  it("completes the turn and leaves a run ended under it", async () => {
    const { run, turnId } = await looped();
    await cancelRun(run);
    const before = await h.readRun(run);

    expect(await h.complete(run, turnId)).toMatchObject({
      kind: "completed",
      stage: { kind: "run_moved" },
    });
    expect(await turnStatus()).toBe("completed");
    expect(await h.readRun(run)).toEqual(before);
    expect(await h.complete(run, turnId)).toMatchObject({ stage: { kind: "run_moved" } });
  });

  it("leaves another run of the conversation, whose checkpoint names another turn", async () => {
    const { run, turnId } = await looped();
    const [row] = await db.select().from(pipelineRuns);
    if (row === undefined) throw new Error("no run");
    const { id: _, ...copy } = row;
    const other = {
      kind: "turn" as const,
      stageIndex: 0,
      iteration: 0,
      owner: stageOwner(stageJob("sibling")),
      turnId: "01936f3e-1f4a-7c3b-9a2d-4e5f6a7b8c9d",
    };
    await db.insert(pipelineRuns).values({ ...copy, stageCheckpoint: other });

    await h.complete(run, turnId);

    const phases = (await h.rows()).runs.map(({ stageCheckpoint }) => stageCheckpoint?.kind);
    expect(phases).toEqual(["ended", "turn"]);
  });

  it("commits the run with the turn: a failed run write completes neither", async () => {
    const { run, turnId } = await looped();
    const stageRuns = Object.assign(new DrizzleStageRunStore(), {
      endStageTurn: async () => {
        throw new Error("connection terminated");
      },
    });
    await expect(completeWith({ stageRuns }, run, turnId)).rejects.toThrow("connection terminated");
    expect(await turnStatus()).toBe("open");
    expect((await h.readRun(run)).stagePhase).toBe("turn");
  });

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

    const completed = await completeWith({ stageRuns, runInTx }, run, turnId);

    expect(completed._unsafeUnwrap()).toMatchObject({ stage: { kind: "run_moved" } });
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
