import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import { losingFirstRace } from "../../test/lost-race.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  J,
  jsonOutputDefinition,
  O,
  type SeededRun,
  STAGE_STATES,
  type StageState,
  stageRunHarness,
} from "../../test/stage-runs.js";
import { messages, profiles, turnIterations } from "../store/schema.js";
import { extractStageArtifact } from "./extract-stage-artifact.js";
import { type ExtractStageArtifactVerdict, stageOwner } from "./stage-activities.js";
import { DrizzleStageRunStore } from "./store/stage-runs.js";
import { takeStageEnding } from "./take-stage-ending.js";
import { GATHER, IMPLEMENT } from "./test-fixtures.js";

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

afterEach(() => {
  h.chat.mockReset();
});

/** A run ended under J, its stage declaring a JSON output, so its extraction is billed. */
async function billed(reply = "it went well"): Promise<SeededRun> {
  const run = await h.seedRun(GATHER, jsonOutputDefinition());
  await h.end(run, J, { kind: "replied" }, reply);
  return run;
}

const takeOver = (run: SeededRun) =>
  takeStageEnding(h.deps, { ...run.cursor, job: O, from: stageOwner(J) });

const REPLAYS: Partial<Record<StageState, ExtractStageArtifactVerdict>> = {
  "extracted of J": { kind: "extracted" },
  "failed on J's artifact": { kind: "invalid" },
};

describe("extractStageArtifact", () => {
  it("stores a text stage's reply, calling no provider", async () => {
    const run = await h.seedState("ended of J");
    const before = await h.readRun(run);

    expect((await h.extract(run, J))._unsafeUnwrap()).toEqual({ kind: "extracted" });

    expect(await h.readRun(run)).toEqual({
      ...before,
      stagePhase: "extracted",
      stageCheckpoint: {
        kind: "extracted",
        stageIndex: 0,
        iteration: 0,
        owner: stageOwner(J),
        turnId:
          before.stageCheckpoint !== null && "turnId" in before.stageCheckpoint
            ? before.stageCheckpoint.turnId
            : null,
        artifact: { kind: "text", text: "the stage's reply" },
      },
    });
    expect(h.chat).not.toHaveBeenCalled();
  });

  it("stores no artifact for a stage that declares no output", async () => {
    const run = await h.seedRun(IMPLEMENT);
    await h.end(run, J);
    await h.extract(run, J);
    expect((await h.readRun(run)).stageCheckpoint).toMatchObject({
      kind: "extracted",
      artifact: null,
    });
  });

  it("converts a JSON stage's reply on the model the reply is stamped with", async () => {
    const run = await billed();
    await db.update(profiles).set({ model: "another-model" });
    h.converts('{"ok": true}');

    expect((await h.extract(run, J))._unsafeUnwrap()).toEqual({ kind: "extracted" });

    expect(h.chat).toHaveBeenCalledOnce();
    expect(h.chat.mock.calls[0]?.[0]).toMatchObject({ model: run.stamp.model });
    expect(JSON.stringify(h.chat.mock.calls[0]?.[0].messages)).toContain("it went well");
    expect((await h.readRun(run)).stageCheckpoint).toMatchObject({
      artifact: { kind: "json", value: { ok: true } },
    });
  });

  it("reads the reply's text blocks, with the turn's iterations and inputs swept", async () => {
    const run = await h.seedState("ended of J");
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

    await h.extract(run, J);

    expect((await h.readRun(run)).stageCheckpoint).toMatchObject({
      artifact: { kind: "text", text: "one two" },
    });
  });

  it("fails the run on a reply that gives no valid output, returning the kind alone", async () => {
    const run = await billed();
    h.converts('{"ok": "PLANTED"}');
    h.converts('{"ok": "PLANTED"}');

    expect((await h.extract(run, J))._unsafeUnwrap()).toEqual({ kind: "invalid" });

    expect(await h.readRun(run)).toMatchObject({
      status: "failed",
      failureReason: "artifact_invalid",
      failureDetail: "/ok must be boolean",
      stagePhase: "ended",
    });
  });

  it.each(STAGE_STATES.filter((state) => state !== "ended of J"))(
    "leaves a run %s as it is, calling no provider",
    async (state) => {
      const run = await h.seedState(state);
      const before = await h.rows();
      h.chat.mockReset();

      expect((await h.extract(run, J))._unsafeUnwrap()).toEqual(
        REPLAYS[state] ?? { kind: "stale", status: before.runs[0]?.status ?? null },
      );
      expect(await h.rows()).toEqual(before);
      expect(h.chat).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["extracted", ['{"ok": true}']],
    ["invalid", ["no", "no"]],
  ])("bills nothing on a retry after it committed %s", async (kind, replies) => {
    const run = await billed();
    replies.forEach(h.converts);
    await h.extract(run, J);
    h.chat.mockClear();

    expect((await h.extract(run, J))._unsafeUnwrap()).toEqual({ kind });
    expect(h.chat).not.toHaveBeenCalled();
  });

  it("bills nothing for the job that takes over a stored artifact", async () => {
    const run = await billed();
    h.converts('{"ok": true}');
    await h.extract(run, J);
    await takeOver(run);
    h.chat.mockClear();

    expect((await h.extract(run, O))._unsafeUnwrap()).toEqual({ kind: "extracted" });
    expect((await h.extract(run, J))._unsafeUnwrap()).toEqual({ kind: "stale", status: "running" });
    expect(h.chat).not.toHaveBeenCalled();
  });

  it("makes no repair call and stores nothing once another job took the ending over", async () => {
    const run = await billed();
    h.chat.mockImplementationOnce(async () => {
      await takeOver(run);
      return {
        content: [{ type: "text", text: "not json" }],
        stopReason: "end_turn",
        model: run.stamp.model,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    });

    expect((await h.extract(run, J))._unsafeUnwrap()).toEqual({ kind: "stale", status: "running" });

    expect(h.chat).toHaveBeenCalledOnce();
    expect(await h.readRun(run)).toMatchObject({
      status: "running",
      stagePhase: "ended",
      stageCheckpoint: { owner: stageOwner(O) },
    });
  });

  it("reads back the artifact another attempt of the job stored during its call", async () => {
    const run = await billed();
    h.chat.mockImplementationOnce(async () => {
      h.converts('{"ok": true}');
      await h.extract(run, J);
      return {
        content: [{ type: "text", text: '{"ok": false}' }],
        stopReason: "end_turn",
        model: run.stamp.model,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    });

    expect((await h.extract(run, J))._unsafeUnwrap()).toEqual({ kind: "extracted" });
    expect((await h.readRun(run)).stageCheckpoint).toMatchObject({
      artifact: { value: { ok: true } },
    });
  });

  it("stores nothing when another job takes over between its write and the retry of it", async () => {
    const run = await billed();
    h.converts('{"ok": true}');
    let wrote = false;
    const store = new DrizzleStageRunStore();
    const stageRuns = Object.assign(new DrizzleStageRunStore(), {
      storeArtifact: async (...args: Parameters<typeof store.storeArtifact>) => {
        await store.storeArtifact(...args);
        wrote = true;
      },
    });
    const runInTx = losingFirstRace(tx, {
      loses: () => wrote,
      meanwhile: async () => {
        await takeOver(run);
      },
    });

    const extracted = await extractStageArtifact(
      { ...h.deps, runInTx, stageRuns },
      { ...run.cursor, job: J, signal: new AbortController().signal },
    );

    expect(extracted._unsafeUnwrap()).toEqual({ kind: "stale", status: "running" });
    expect((await h.readRun(run)).stagePhase).toBe("ended");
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

    expect((await h.extract(run, J))._unsafeUnwrapErr()).toEqual({ kind });
    expect(await h.rows()).toEqual(before);
  });

  it("returns auth for a model with no usable route", async () => {
    const run = await billed();
    const extracted = await extractStageArtifact(
      {
        ...h.deps,
        resolveProvider: async () => {
          throw new ProviderConfigError("PLANTED");
        },
      },
      { ...run.cursor, job: J, signal: new AbortController().signal },
    );
    expect(extracted._unsafeUnwrapErr()).toEqual({ kind: "auth" });
  });

  it("throws only its cancellation, and stores nothing, once cancelled", async () => {
    const run = await billed();
    const cancel = new AbortController();
    const reason = new Error("cancelled");
    h.chat.mockImplementationOnce(async (_params, options) => {
      cancel.abort(reason);
      expect(options?.signal?.aborted).toBe(true);
      throw new Error("PLANTED");
    });

    await expect(h.extract(run, J, cancel.signal)).rejects.toBe(reason);
    expect((await h.readRun(run)).stagePhase).toBe("ended");
  });

  it("stores nothing for an answer that arrives after the cancellation", async () => {
    const run = await billed();
    const cancel = new AbortController();
    const reason = new Error("cancelled");
    h.chat.mockImplementationOnce(async () => {
      cancel.abort(reason);
      return {
        content: [{ type: "text", text: '{"ok": true}' }],
        stopReason: "end_turn",
        model: run.stamp.model,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    });

    await expect(h.extract(run, J, cancel.signal)).rejects.toBe(reason);
    expect((await h.readRun(run)).stagePhase).toBe("ended");
  });
});
