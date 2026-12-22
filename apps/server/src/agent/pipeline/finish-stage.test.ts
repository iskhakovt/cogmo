import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import { losingFirstRace } from "../../test/lost-race.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  J,
  jsonOutputDefinition,
  type SeededRun,
  STAGE_STATES,
  type StageState,
  stageRunHarness,
} from "../../test/stage-runs.js";
import { messages, profiles, turnIterations } from "../store/schema.js";
import { failStageRun } from "./fail-stage-run.js";
import { finishStage } from "./finish-stage.js";
import type { FinishStageVerdict } from "./stage-activities.js";
import { DrizzleStageRunStore } from "./store/stage-runs.js";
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
  h.chat.mockReset();
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

/** A run whose ended stage declares a JSON output, so its conversion is billed. */
async function billed(reply = "it went well"): Promise<SeededRun> {
  const run = await h.seedRun(GATHER, jsonOutputDefinition());
  await h.end(run, J, { kind: "replied" }, reply);
  return run;
}

const answer = (run: SeededRun, text: string) => ({
  content: [{ type: "text" as const, text }],
  stopReason: "end_turn" as const,
  model: run.stamp.model,
  usage: { inputTokens: 1, outputTokens: 1 },
});

/** The run failed under the finish, as a dead job's late report does. */
const failRun = (run: SeededRun) =>
  failStageRun(h.deps, {
    ...run.cursor,
    workflowId: J,
    failure: { reason: "stage_error", detail: "report_terminated" },
  });

/** The deps of a finish whose first advance loses its race to `meanwhile`. */
function losingAdvance(meanwhile: () => Promise<unknown>) {
  let wrote = false;
  const store = new DrizzleStageRunStore();
  const stageRuns = Object.assign(new DrizzleStageRunStore(), {
    advanceRun: async (...args: Parameters<typeof store.advanceRun>) => {
      await store.advanceRun(...args);
      wrote = true;
    },
  });
  const runInTx = losingFirstRace(tx, {
    loses: () => wrote,
    meanwhile: async () => {
      await meanwhile();
    },
  });
  return { ...h.deps, runInTx, stageRuns };
}

const signal = new AbortController().signal;

const REPLAYS: Partial<Record<StageState, FinishStageVerdict>> = {
  "failed on its artifact": { kind: "invalid" },
  completed: { kind: "completed" },
  "at another cursor": { kind: "advanced" },
};

describe("finishStage", () => {
  it("moves the run to the next stage, a text stage's reply under its own, calling no provider", async () => {
    const run = await h.seedState("ended");

    expect((await h.finish(run))._unsafeUnwrap()).toEqual({ kind: "advanced" });

    expect(await h.readRun(run)).toMatchObject({
      status: "running",
      currentStage: PLAN_GATE.id,
      stageIndex: PLAN_GATE.index,
      iteration: 0,
      stagePhase: "none",
      stageCheckpoint: null,
      stageOutputs: { [GATHER.id]: { kind: "text", text: "the stage's reply" } },
    });
    expect(h.chat).not.toHaveBeenCalled();
  });

  it("owes the next stage's event in the advance's transaction, once", async () => {
    const run = await h.seedState("ended");
    const due = {
      id: `pipeline-stage-due-${run.cursor.runId}-${PLAN_GATE.index}-0`,
      name: "pipeline/stage.due",
      data: {
        runId: run.cursor.runId,
        conversationId: run.conversationId,
        stageIndex: PLAN_GATE.index,
        iteration: 0,
      },
    };

    await h.finish(run);
    expect(await h.owed()).toEqual([due]);
    await h.finish(run);
    expect(await h.owed()).toEqual([due]);
  });

  it("completes the run after its last stage, keeping the phase, with no output for none declared", async () => {
    const run = await h.ended(IMPLEMENT);
    const before = await h.readRun(run);

    expect((await h.finish(run))._unsafeUnwrap()).toEqual({ kind: "completed" });

    expect(await h.readRun(run)).toEqual({ ...before, status: "completed" });
    expect(await h.owed()).toEqual([]);
    expect(before.stageOutputs).toEqual({});
    expect(h.chat).not.toHaveBeenCalled();
  });

  it("converts a JSON stage's reply on the model the reply is stamped with", async () => {
    const run = await billed();
    await db.update(profiles).set({ model: "another-model" });
    h.converts('{"ok": true}');

    expect((await h.finish(run))._unsafeUnwrap()).toEqual({ kind: "advanced" });

    expect(h.chat).toHaveBeenCalledOnce();
    expect(h.chat.mock.calls[0]?.[0]).toMatchObject({ model: run.stamp.model });
    expect(JSON.stringify(h.chat.mock.calls[0]?.[0].messages)).toContain("it went well");
    expect((await h.readRun(run)).stageOutputs).toEqual({
      [GATHER.id]: { kind: "json", value: { ok: true } },
    });
  });

  it("reads the reply's text blocks, with the turn's iterations swept", async () => {
    const run = await h.seedState("ended");
    await db.delete(turnIterations);
    await db
      .update(messages)
      .set({
        content: [
          { type: "thinking", thinking: "hm", signature: "s" },
          { type: "text", text: "one " },
          { type: "text", text: "two" },
        ],
      })
      .where(eq(messages.role, "assistant"));

    await h.finish(run);

    expect((await h.readRun(run)).stageOutputs).toEqual({
      [GATHER.id]: { kind: "text", text: "one two" },
    });
  });

  it("fails the run on a reply that gives no valid output, returning the kind alone", async () => {
    const run = await billed();
    h.converts('{"ok": "PLANTED"}');
    h.converts('{"ok": "PLANTED"}');

    expect((await h.finish(run))._unsafeUnwrap()).toEqual({ kind: "invalid" });

    expect(await h.readRun(run)).toMatchObject({
      status: "failed",
      failureReason: "artifact_invalid",
      failureDetail: "/ok must be boolean",
      stagePhase: "ended",
    });
  });

  it.each(STAGE_STATES.filter((state) => state !== "ended"))(
    "leaves a run %s as it is, calling no provider",
    async (state) => {
      const run = await h.seedState(state);
      const before = await h.rows();
      h.chat.mockReset();

      expect((await h.finish(run))._unsafeUnwrap()).toEqual(
        REPLAYS[state] ?? { kind: "stale", status: before.runs[0]?.status ?? null },
      );
      expect(await h.rows()).toEqual(before);
      expect(h.chat).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["advanced", ['{"ok": true}']],
    ["invalid", ["no", "no"]],
  ])("bills nothing on a retry after it committed %s", async (kind, replies) => {
    const run = await billed();
    replies.forEach(h.converts);
    await h.finish(run);
    h.chat.mockClear();

    expect((await h.finish(run))._unsafeUnwrap()).toEqual({ kind });
    expect(h.chat).not.toHaveBeenCalled();
  });

  it("bills the conversion again when its transaction was lost", async () => {
    const run = await billed();
    h.converts('{"ok": true}');
    const lost = Object.assign(new DrizzleStageRunStore(), {
      advanceRun: async () => {
        throw new Error("connection terminated");
      },
    });
    await expect(
      finishStage({ ...h.deps, stageRuns: lost }, { ...run.cursor, signal }),
    ).rejects.toThrow("connection terminated");
    expect((await h.readRun(run)).stagePhase).toBe("ended");

    h.converts('{"ok": true}');
    expect((await h.finish(run))._unsafeUnwrap()).toEqual({ kind: "advanced" });
    expect(h.chat).toHaveBeenCalledTimes(2);
  });

  it("makes no repair call and writes nothing once the run failed during its first", async () => {
    const run = await billed();
    h.chat.mockImplementationOnce(async () => {
      await failRun(run);
      return answer(run, "not json");
    });

    expect((await h.finish(run))._unsafeUnwrap()).toEqual({ kind: "stale", status: "failed" });

    expect(h.chat).toHaveBeenCalledOnce();
    expect(await h.readRun(run)).toMatchObject({
      status: "failed",
      failureReason: "stage_error",
      failureDetail: "report_terminated",
    });
  });

  it.each([
    ["a valid reply", ['{"ok": false}']],
    ["an invalid reply", ["no", "no"]],
  ])("keeps the advance another attempt committed during its call, with %s", async (_, replies) => {
    const run = await billed();
    const [first = "", ...rest] = replies;
    h.chat.mockImplementationOnce(async () => {
      h.converts('{"ok": true}');
      await h.finish(run);
      rest.forEach(h.converts);
      return answer(run, first);
    });

    expect((await h.finish(run))._unsafeUnwrap()).toEqual({ kind: "advanced" });
    expect(await h.readRun(run)).toMatchObject({
      status: "running",
      stageIndex: PLAN_GATE.index,
      stageOutputs: { [GATHER.id]: { value: { ok: true } } },
    });
  });

  it("writes nothing when the run fails between its write and the retry of it", async () => {
    const run = await h.seedState("ended");

    const finished = await finishStage(
      losingAdvance(() => failRun(run)),
      { ...run.cursor, signal },
    );

    expect(finished._unsafeUnwrap()).toEqual({ kind: "stale", status: "failed" });
    expect(await h.readRun(run)).toMatchObject({ status: "failed", stageOutputs: {} });
  });

  it("writes nothing on a stage whose checkpoint names another turn than it converted", async () => {
    const run = await h.seedState("ended");
    const store = new DrizzleStageRunStore();
    const stageRuns = Object.assign(new DrizzleStageRunStore(), {
      lockStageRun: async (...args: Parameters<typeof store.lockStageRun>) => {
        const locked = await store.lockStageRun(...args);
        return locked && { ...locked, turnId: "01936f3e-1f4a-7c3b-9a2d-4e5f6a7b8c9d" };
      },
    });
    const before = await h.rows();

    const finished = await finishStage({ ...h.deps, stageRuns }, { ...run.cursor, signal });

    expect(finished._unsafeUnwrap()).toEqual({ kind: "stale", status: "running" });
    expect(await h.rows()).toEqual(before);
  });

  it.each([
    ["provider_unavailable", Object.assign(new Error("PLANTED"), { status: 429 })],
    ["provider_unavailable", Object.assign(new Error("PLANTED"), { status: 503 })],
    ["auth", Object.assign(new Error("PLANTED"), { status: 401 })],
    ["billing", Object.assign(new Error("PLANTED"), { status: 402 })],
    ["bad_request", Object.assign(new Error("PLANTED"), { status: 400 })],
  ])("returns %s for a provider's refusal, writing nothing", async (kind, refusal) => {
    const run = await billed();
    const before = await h.rows();
    h.chat.mockRejectedValueOnce(refusal);

    expect((await h.finish(run))._unsafeUnwrapErr()).toEqual({ kind });
    expect(await h.rows()).toEqual(before);
  });

  it("returns auth for a model with no usable route", async () => {
    const run = await billed();
    const finished = await finishStage(
      {
        ...h.deps,
        resolveProvider: async () => {
          throw new ProviderConfigError("PLANTED");
        },
      },
      { ...run.cursor, signal },
    );
    expect(finished._unsafeUnwrapErr()).toEqual({ kind: "auth" });
  });

  it("throws its cancellation before it calls the provider", async () => {
    const run = await billed();
    const reason = new Error("cancelled");
    await expect(h.finish(run, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(h.chat).not.toHaveBeenCalled();
  });

  it("throws only its cancellation, and writes nothing, once cancelled", async () => {
    const run = await billed();
    const cancel = new AbortController();
    const reason = new Error("cancelled");
    h.chat.mockImplementationOnce(async (_params, options) => {
      cancel.abort(reason);
      expect(options?.signal?.aborted).toBe(true);
      throw new Error("PLANTED");
    });

    await expect(h.finish(run, cancel.signal)).rejects.toBe(reason);
    expect((await h.readRun(run)).stagePhase).toBe("ended");
  });

  it("writes nothing for an answer that arrives after the cancellation", async () => {
    const run = await billed();
    const cancel = new AbortController();
    const reason = new Error("cancelled");
    h.chat.mockImplementationOnce(async () => {
      cancel.abort(reason);
      return answer(run, '{"ok": true}');
    });

    await expect(h.finish(run, cancel.signal)).rejects.toBe(reason);
    expect((await h.readRun(run)).stagePhase).toBe("ended");
  });
});
