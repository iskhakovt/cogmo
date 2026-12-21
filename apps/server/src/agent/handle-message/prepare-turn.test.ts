import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import { expectDefined } from "../../test/assertions.js";
import { mockVoiceBundle, mockVoiceResolver } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  admitScheduledTurn,
  OVER_BUDGET,
  preparationRowCounts,
  readOpenTurn,
  seedRows,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { DrizzleAgentStore } from "../store/index.js";
import { buildTurnInputs, prepareTurn } from "./prepare-turn.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const HISTORY = [1, 2, 3, 4].flatMap((n) => [
  { role: "user" as const, content: `question ${n}` },
  { role: "assistant" as const, content: `answer ${n}` },
]);

const VOICE = [{ type: "voice" as const, path: "voice/clip.ogg", mediaType: "audio/ogg" }];

/** An error carrying an HTTP status, as the SDKs' errors do. */
function httpError(status: number): Error {
  return Object.assign(new Error(`status ${status}`), { status });
}

async function failTurn(conversationId: string, turnId: string): Promise<void> {
  const turn = await readOpenTurn(tx, turnId);
  await tx(async (trx) =>
    store.failTurn(
      trx,
      expectDefined(await store.lockConversationForTurn(trx, conversationId), "lock"),
      turn.executionKey,
      "internal",
    ),
  );
}

describe("prepareTurn", () => {
  it("writes the turn's user row and its frozen inputs, and returns the voice decision", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const prepared = await prepareTurn(prep.deps, { turnId });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    const turn = await readOpenTurn(tx, turnId);
    expect(turn.userMessageId).not.toBeNull();
    await expect(tx((trx) => store.getTurnInputs(trx, turnId))).resolves.toMatchObject({
      voiceMode: false,
      pins: { compactionCutoff: null, viewRewrite: null },
    });
  });

  it("returns a prepared turn's stored decision with no provider call and no write", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    await prepareTurn(prep.deps, { turnId });
    const before = await preparationRowCounts(db);
    prep.countTokens.mockClear();

    const again = await prepareTurn(prep.deps, { turnId });

    expect(again).toEqual(ok({ kind: "prepared", voice: false }));
    expect(prep.countTokens).not.toHaveBeenCalled();
    await expect(preparationRowCounts(db)).resolves.toEqual(before);
  });

  it("re-runs an attempt that died before its inputs, writing no row twice", async () => {
    const base = new DrizzleAgentStore();
    const insertOrRecoverTurnInputs = vi
      .fn<typeof base.insertOrRecoverTurnInputs>()
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockImplementation((trx, id, inputs) => base.insertOrRecoverTurnInputs(trx, id, inputs));
    const prep = await turnPreparation(tx, {
      agentStore: { ...base, insertOrRecoverTurnInputs },
    });
    const ids = await seedRows(tx, prep, HISTORY);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    await expect(prepareTurn(prep.deps, { turnId })).rejects.toThrow("connection lost");
    const partial = await preparationRowCounts(db);

    const retried = await prepareTurn(prep.deps, { turnId });

    expect(retried.isOk()).toBe(true);
    // The first attempt stored the user row, the summary, the epoch and the
    // turn context; the retry finds each and adds only the inputs.
    expect(partial).toEqual({
      messages: HISTORY.length + 1,
      summaries: 1,
      snapshots: 1,
      turnContexts: 1,
      turnInputs: 0,
    });
    await expect(preparationRowCounts(db)).resolves.toEqual({ ...partial, turnInputs: 1 });
    // The retry loads under the stored summary, so it summarizes nothing again.
    expect(prep.chat).toHaveBeenCalledTimes(1);
    await expect(tx((trx) => store.getTurnInputs(trx, turnId))).resolves.toMatchObject({
      pins: { compactionCutoff: ids[2], viewRewrite: null },
    });
  });

  it("skips transcription on a re-run once the user row is written", async () => {
    const stt = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "spoken words" }) };
    const prep = await turnPreparation(tx, {
      voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt })),
    });
    prep.countTokens.mockRejectedValueOnce(httpError(503));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, VOICE);

    const first = await prepareTurn(prep.deps, { turnId });
    const second = await prepareTurn(prep.deps, { turnId });

    expect(first).toEqual(err({ kind: "provider_unavailable" }));
    expect(second.isOk()).toBe(true);
    expect(stt.stt).toHaveBeenCalledTimes(1);
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 1, turnInputs: 1 });
  });

  it("fails a voice batch with no speech-to-text configured as auth, writing no user row", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, VOICE);

    const prepared = await prepareTurn(prep.deps, { turnId });

    expect(prepared).toEqual(err({ kind: "auth" }));
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 0, turnInputs: 0 });
  });

  it.each([
    { error: httpError(503), kind: "provider_unavailable" },
    { error: httpError(429), kind: "provider_unavailable" },
    { error: new Error("socket hang up"), kind: "provider_unavailable" },
    { error: httpError(401), kind: "auth" },
    { error: httpError(403), kind: "auth" },
    { error: httpError(402), kind: "billing" },
    { error: httpError(400), kind: "bad_request" },
  ])(
    "fails as $kind on a count that fails with $error.message, freezing nothing",
    async ({ error, kind }) => {
      const prep = await turnPreparation(tx);
      prep.countTokens.mockRejectedValueOnce(error);
      const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");

      const prepared = await prepareTurn(prep.deps, { turnId });

      expect(prepared).toEqual(err({ kind }));
      await expect(preparationRowCounts(db)).resolves.toMatchObject({ turnInputs: 0 });
    },
  );

  it("fails as auth when the turn's route has no usable configuration", async () => {
    const prep = await turnPreparation(tx);
    prep.deps.resolveProvider = () => Promise.reject(new ProviderConfigError("no secret"));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");

    const prepared = await prepareTurn(prep.deps, { turnId });

    expect(prepared).toEqual(err({ kind: "auth" }));
  });

  it("returns turn_failed for a failed turn, writing nothing", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    await failTurn(prep.conversationId, turnId);

    const prepared = await prepareTurn(prep.deps, { turnId });

    expect(prepared).toEqual(ok({ kind: "turn_failed" }));
    expect(prep.countTokens).not.toHaveBeenCalled();
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 0 });
  });

  it("throws for a completed turn, which only persistTurn settles", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    await prepareTurn(prep.deps, { turnId });
    const turn = await readOpenTurn(tx, turnId);
    await tx(async (trx) =>
      store.completeTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, prep.conversationId), "lock"),
        turnId,
        expectDefined(turn.userMessageId, "user row"),
      ),
    );

    await expect(prepareTurn(prep.deps, { turnId })).rejects.toThrow("is completed");
  });
});

describe("buildTurnInputs", () => {
  it("returns turn_failed when the turn settles before its user row, writing none", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    const read = await readOpenTurn(tx, turnId);
    await failTurn(prep.conversationId, turnId);

    const built = await buildTurnInputs(prep.deps, { turn: read });

    expect(built).toEqual(ok({ kind: "turn_failed" }));
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 0 });
  });
});
