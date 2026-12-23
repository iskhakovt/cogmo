import { eq } from "drizzle-orm";
import { match, P } from "ts-pattern";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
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
import { openPipelineTurn } from "../../test/turn-preparation.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { conversations, turns } from "../store/schema.js";
import { openStageTurn } from "./open-stage-turn.js";
import type { OpenStageTurnVerdict } from "./stage-activities.js";
import { buildStagePrompt } from "./stage-prompt.js";
import { DrizzleStageRunStore } from "./store/stage-runs.js";
import { GATHER, PLAN_GATE, validPipelineDefinition } from "./test-fixtures.js";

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

const VERDICTS: Record<StageState, OpenStageTurnVerdict["kind"]> = {
  none: "opened",
  "turn of J": "opened",
  "turn of O": "held",
  ended: "stale",
  parked: "stale",
  "failed in none": "stale",
  "failed with its turn": "stale",
  "failed on a degraded turn": "stale",
  "failed on a truncated turn": "stale",
  "failed on its artifact": "stale",
  completed: "stale",
  cancelled: "stale",
  "at another cursor": "spent",
  queued: "stale",
  "no row": "stale",
};

describe("openStageTurn", () => {
  it("opens a run nothing is opened on: the prompt, the turn and the run's phase", async () => {
    const run = await h.seedRun();

    const opened = await h.open(run, J);

    assertKind(opened, "opened");
    const [turn] = await db.select().from(turns);
    expect(turn).toMatchObject({
      id: opened.turnId,
      executionKey: J,
      conversationId: run.conversationId,
      status: "open",
      batchSource: "pipeline",
      pauses: 0,
      probedCooldownEpoch: null,
      deferredIds: [],
      settlementWake: "none",
      userMessageId: null,
    });
    expect(opened.openedAt).toBe(turn?.createdAt.toISOString());
    const definition = validPipelineDefinition();
    const [prompt] = await db.select().from(inboundMessages);
    expect(prompt).toMatchObject({
      id: turn?.inboundIds[0],
      source: "pipeline",
      batchStatus: "exempt",
      turnId: null,
      idempotencyKey: `pipeline:${run.cursor.runId}:${GATHER.id}:0`,
      content: buildStagePrompt({
        definition,
        stage: expectDefined(definition.stages[0], "stage"),
        stageOutputs: {},
      }),
    });
    expect(await h.readRun(run)).toMatchObject({
      status: "running",
      stagePhase: "turn",
      stageCheckpoint: {
        kind: "turn",
        stageIndex: 0,
        iteration: 0,
        turnId: opened.turnId,
      },
    });
  });

  it.each(STAGE_STATES.filter((state) => state !== "none"))(
    "leaves a run %s as it is",
    async (state) => {
      const run = await h.seedState(state);
      const before = await h.rows();

      const opened = await h.open(run, J);

      expect(opened.kind).toBe(VERDICTS[state]);
      expect(await h.rows()).toEqual(before);
      match(opened)
        .with({ kind: P.union("opened", "held") }, ({ turnId }) =>
          expect(turnId).toBe(before.turns[0]?.id),
        )
        .with({ kind: "stale" }, ({ status }) =>
          expect(status).toBe(before.runs[0]?.status ?? null),
        )
        .with({ kind: "spent" }, () => undefined)
        .exhaustive();
    },
  );

  it("returns the same turn and opening time to a later call under its workflow id", async () => {
    const run = await h.seedRun();
    const first = await h.open(run, J);
    expect(await h.open(run, J)).toEqual(first);
  });

  it("opens nothing while another turn holds the conversation", async () => {
    const run = await h.seedRun();
    const held = await openPipelineTurn(db, tx, run.conversationId);
    const before = await h.rows();

    expect(await h.open(run, J)).toEqual({ kind: "held", turnId: held.id });
    expect(await h.rows()).toEqual(before);
  });

  it("opens over the prompt an earlier writer left under the stage's key", async () => {
    const run = await h.seedRun();
    const { id } = await tx((trx) =>
      h.deps.transportStore.insertKeyedPipelineInbound(trx, {
        conversationId: run.conversationId,
        content: "the prompt",
        platformTs: new Date(),
        idempotencyKey: `pipeline:${run.cursor.runId}:${GATHER.id}:0`,
      }),
    );

    await h.openTurnOf(run, J);

    expect(await db.select({ id: inboundMessages.id }).from(inboundMessages)).toEqual([{ id }]);
    expect((await db.select().from(turns))[0]?.inboundIds).toEqual([id]);
  });

  describe("on a stage restarted since the job's turn", () => {
    it("opens a second turn on the same prompt for another job", async () => {
      const { run, turnId } = await h.restarted(J);

      const opened = await h.openTurnOf(run, O);

      const rows = await db.select().from(turns).orderBy(turns.id);
      expect(rows.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: turnId, status: "failed" },
        { id: opened, status: "open" },
      ]);
      expect(rows[1]?.inboundIds).toEqual(rows[0]?.inboundIds);
      expect(await db.select().from(inboundMessages)).toHaveLength(1);
      expect(await h.readRun(run)).toMatchObject({ stageCheckpoint: { turnId: opened } });
    });

    it.each([
      ["nothing opened since", async () => undefined],
      [
        "another turn holding the conversation",
        async (run: SeededRun) => {
          await openPipelineTurn(db, tx, run.conversationId);
        },
      ],
      [
        "the new job's turn held",
        async (run: SeededRun) => {
          await h.openTurnOf(run, O);
        },
      ],
      [
        "the new job's turn completed",
        async (run: SeededRun) => {
          await h.end(run, O);
        },
      ],
    ])("is spent for the job itself, with %s", async (_name, since) => {
      const { run } = await h.restarted(J);
      await since(run);
      const before = await h.rows();

      expect(await h.open(run, J)).toEqual({ kind: "spent" });
      expect(await h.rows()).toEqual(before);
      expect((await h.readRun(run)).status).toBe("running");
    });
  });

  it("opens no turn at a gate", async () => {
    const run = await h.seedRun(PLAN_GATE);
    expect(await h.open(run, J)).toEqual({ kind: "stale", status: "running" });
    expect(await db.select().from(turns)).toEqual([]);
  });

  it("holds the turn a job opened between the attempt's first run and its retry", async () => {
    const run = await h.seedRun();
    let wrote = false;
    const stageRuns = new DrizzleStageRunStore();
    const watched = Object.assign(new DrizzleStageRunStore(), {
      openStageTurn: async (...args: Parameters<typeof stageRuns.openStageTurn>) => {
        await stageRuns.openStageTurn(...args);
        wrote = true;
      },
    });
    let theirs = "";
    const runInTx = losingFirstRace(tx, {
      loses: () => wrote,
      meanwhile: async () => {
        theirs = await h.openTurnOf(run, O);
      },
    });

    const opened = await openStageTurn(
      { ...h.deps, runInTx, stageRuns: watched },
      { ...run.cursor, workflowId: J },
    );

    expect(opened._unsafeUnwrap()).toEqual({ kind: "held", turnId: theirs });
    expect(await db.select().from(turns)).toHaveLength(1);
  });

  it("returns a conversation it can't lock as its error", async () => {
    const run: SeededRun = await h.seedRun();
    const opened = await openStageTurn(
      {
        ...h.deps,
        turnStore: Object.assign(Object.create(h.deps.turnStore), {
          lockConversationForTurn: async () => undefined,
        }),
      },
      { ...run.cursor, workflowId: J },
    );
    expect(opened._unsafeUnwrapErr()).toEqual({ kind: "conversation_not_found" });
    expect(
      await db.select().from(conversations).where(eq(conversations.id, run.conversationId)),
    ).toHaveLength(1);
  });
});
