import { eq } from "drizzle-orm";
import { err, ok } from "neverthrow";
import * as R from "remeda";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
import { memoryRecallFailures, promptServerMismatches } from "../../metrics.js";
import type { SkillRunMessageOutcome } from "../../skills/store/run-messages.js";
import { skillRunMessages } from "../../skills/store/schema.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { mockMemoryProvider, mockVoiceBundle, mockVoiceResolver } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedSkillResult } from "../../test/skill-run-fixtures.js";
import {
  admitScheduledTurn,
  moveToClass,
  OVER_BUDGET,
  offerEveryTool,
  preparationRowCounts,
  readOpenTurn,
  seedRows,
  summaryResponse,
  type TurnPreparation,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import { profiles, turnContexts, turnOrigins, turns } from "../store/schema.js";
import { ToolRegistry } from "../tools.js";
import { RECALL_UNAVAILABLE, SKILL_RESULTS_HEADER, SKILL_RESULTS_SHOWN } from "../turn-context.js";
import { buildTurnInputs, type PrepareTurnDeps, prepareTurn } from "./prepare-turn.js";
import { rebuildTurnView } from "./rebuild-turn-view.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();

/** A delivery router whose one reply target can take voice, or can't. */
function voiceRouter(voice: boolean) {
  return {
    resolveReplyTargets: vi.fn().mockResolvedValue([{ sessionId: "s", voice, batch: true }]),
  };
}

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

/** The messages a prepared turn's requests send, as `rebuildTurnView` rebuilds them from rows. */
async function rebuiltBytes(prep: TurnPreparation, turnId: string): Promise<string> {
  const turn = expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
  const inputs = expectDefined(await tx((trx) => store.getTurnInputs(trx, turnId)), "inputs");
  const transcript = await rebuildTurnView(prep.deps, {
    conversationId: prep.conversationId,
    userMessageId: expectDefined(turn.userMessageId, "user row"),
    inputs,
    log: logger,
  });
  return JSON.stringify(transcript.request().messages);
}

/** The messages of every warning logged, on the root logger or a child, until `restore`. */
function spyWarnings() {
  const warn = vi.spyOn(logger, "warn");
  const child = logger.child<string>({});
  const childWarn = vi.spyOn(child, "warn");
  vi.spyOn(logger, "child").mockReturnValue(child);
  return {
    messages: () => [...warn.mock.calls, ...childWarn.mock.calls].map((call) => call.at(-1)),
    restore: () => vi.restoreAllMocks(),
  };
}

/** Complete the turn, as `persistTurn` does once it has replied. */
async function completeTurn(prep: TurnPreparation, turnId: string): Promise<void> {
  const turn = await readOpenTurn(tx, turnId);
  await tx(async (trx) =>
    store.completeTurn(
      trx,
      expectDefined(await store.lockConversationForTurn(trx, prep.conversationId), "lock"),
      turnId,
      expectDefined(turn.userMessageId, "user row"),
    ),
  );
}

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

/**
 * The agent store with every write `prepareTurn` makes spied, each still
 * writing through.
 */
function spiedWrites() {
  const base = new DrizzleAgentStore();
  const spies = {
    insertMessage: vi.fn(base.insertMessage),
    setTurnUserMessage: vi.fn(base.setTurnUserMessage),
    insertOrRecoverSummary: vi.fn(base.insertOrRecoverSummary),
    insertOrRecoverSystemPromptSnapshot: vi.fn(base.insertOrRecoverSystemPromptSnapshot),
    insertOrRecoverTurnContext: vi.fn(base.insertOrRecoverTurnContext),
    insertOrRecoverTurnInputs: vi.fn(base.insertOrRecoverTurnInputs),
    lockConversationForTurn: vi.fn(base.lockConversationForTurn),
  };
  return {
    agentStore: { ...base, ...spies },
    clear: () => {
      for (const spy of Object.values(spies)) spy.mockClear();
    },
    spies,
    expectNone: () => {
      for (const [name, spy] of Object.entries(spies)) {
        expect(spy.mock.calls, name).toHaveLength(0);
      }
    },
    /** Each write's call count; a write `counts` doesn't name made none. */
    expectCalls: (counts: Partial<Record<keyof typeof spies, number>>) => {
      for (const [name, spy] of R.entries(spies)) {
        expect(spy.mock.calls, name).toHaveLength(counts[name] ?? 0);
      }
    },
  };
}

describe("prepareTurn", () => {
  it("writes the turn's user row and its frozen inputs, and returns the voice decision", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    const turn = await readOpenTurn(tx, turnId);
    expect(turn.userMessageId).not.toBeNull();
    await expect(tx((trx) => store.getTurnInputs(trx, turnId))).resolves.toMatchObject({
      voiceMode: false,
      pins: { compactionCutoff: null, viewRewrite: null },
    });
  });

  it("names the channel of a chat a system move took before the turn was prepared", async () => {
    const prep = await turnPreparation(tx);
    const { conversationId } = prep;
    const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
    await tx(async (trx) => {
      const channel = await transportStore.createChannel(trx, {
        type: "telegram",
        credentials: {},
        identityMode: "mapped",
      });
      const { session } = await transportStore.swapSession(trx, channel.id, "chat", {
        conversationId,
        receive: "routed",
      });
      await trx.update(turns).set({ batchSource: "user" }).where(eq(turns.id, turnId));
      await trx
        .update(inboundMessages)
        .set({ source: "user", channelSessionId: session.id })
        .where(eq(inboundMessages.turnId, turnId));
      const asked = expectDefined(await store.getConversation(trx, conversationId), "conversation");
      const onto = await store.createConversation(trx, {
        userId: asked.userId,
        profileId: asked.profileId,
        isPrivate: true,
      });
      await transportStore.moveSession(trx, channel.id, "chat", {
        conversationId: onto.id,
        receive: "routed",
      });
    });

    expect((await prepareTurn(prep.deps, { turnId, generation: 0 })).isOk()).toBe(true);

    const [stored] = await db.select().from(turnContexts);
    expect(stored?.context.channelTypes).toEqual(["telegram"]);
  });

  it.each([
    { source: "scheduled", refusedTools: ["restricted"] },
    { source: "user", refusedTools: [] },
  ] as const)("records a $source turn's source and the tools it is refused", async (turn) => {
    const tools = new ToolRegistry();
    for (const [name, requires] of [
      ["open", "any_turn"],
      ["restricted", "user_turn"],
    ] as const) {
      tools.register({
        name,
        requires,
        retry: "safe",
        description: "A test tool.",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ok("ok"),
      });
    }
    const prep = await turnPreparation(tx, { tools });
    await offerEveryTool(db, prep);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question");
    await db.update(turns).set({ batchSource: turn.source }).where(eq(turns.id, turnId));

    expect((await prepareTurn(prep.deps, { turnId, generation: 0 })).isOk()).toBe(true);

    const [stored] = await db.select().from(turnContexts);
    expect(stored?.context.authority).toEqual(turn);
    expect(stored?.rendered.includes("Turn source: scheduled task.")).toBe(
      turn.source === "scheduled",
    );
  });

  it("returns a prepared turn's stored decision with no provider call and no write", async () => {
    const writes = spiedWrites();
    const prep = await turnPreparation(tx, { agentStore: writes.agentStore });
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    await prepareTurn(prep.deps, { turnId, generation: 0 });
    prep.countTokens.mockClear();
    writes.clear();

    const again = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(again).toEqual(ok({ kind: "prepared", voice: false }));
    writes.expectNone();
    expect(prep.countTokens).not.toHaveBeenCalled();
  });

  it("re-runs an attempt that died before its inputs, recovering its rows and adding the inputs", async () => {
    const writes = spiedWrites();
    writes.spies.insertOrRecoverTurnInputs.mockRejectedValueOnce(new Error("connection lost"));
    const prep = await turnPreparation(tx, { agentStore: writes.agentStore });
    const ids = await seedRows(tx, prep, HISTORY);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    await expect(prepareTurn(prep.deps, { turnId, generation: 0 })).rejects.toThrow(
      "connection lost",
    );
    const partial = await preparationRowCounts(db);
    writes.clear();

    const retried = await prepareTurn(prep.deps, { turnId, generation: 0 });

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
    // Its writes: the turn's origin, the turn context's keyed insert, which
    // recovers the stored row, and the inputs, each under the conversation's lock.
    writes.expectCalls({
      insertOrRecoverTurnContext: 1,
      insertOrRecoverTurnInputs: 1,
      lockConversationForTurn: 3,
    });
    // The retry loads under the stored summary, so it summarizes nothing again.
    expect(prep.chat).toHaveBeenCalledTimes(1);
    await expect(tx((trx) => store.getTurnInputs(trx, turnId))).resolves.toMatchObject({
      pins: { compactionCutoff: ids[2], viewRewrite: null },
    });
  });

  it.each([
    { rerun: "under the same class", moved: null, origin: { kind: "class", name: "sealed" } },
    // Its view holds the class it began under and the one it was built under.
    { rerun: "once the profile changed class", moved: "open", origin: { kind: "unknown" } },
    {
      rerun: "with a row older than the record",
      moved: null,
      legacy: true,
      origin: { kind: "unknown" },
    },
  ])("has one origin when re-run $rerun: $origin.kind", async ({ moved, legacy, origin }) => {
    const prep = await turnPreparation(tx);
    await moveToClass(tx, prep, "sealed");
    prep.countTokens.mockRejectedValueOnce(httpError(503));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question");
    await prepareTurn(prep.deps, { turnId, generation: 0 });
    if (moved !== null) await moveToClass(tx, prep, moved);
    if (legacy === true) await db.delete(turnOrigins);

    expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));

    const { userMessageId } = await readOpenTurn(tx, turnId);
    const read = await tx((trx) =>
      store.getTurnOriginByMessage(trx, expectDefined(userMessageId, "user row")),
    );
    expect(read).toEqual(origin);
  });

  it("skips transcription on a re-run once the user row is written", async () => {
    const stt = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "spoken words" }) };
    const prep = await turnPreparation(tx, {
      voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt })),
    });
    prep.countTokens.mockRejectedValueOnce(httpError(503));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, VOICE);

    const first = await prepareTurn(prep.deps, { turnId, generation: 0 });
    const second = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(first).toEqual(err({ kind: "provider_unavailable" }));
    expect(second.isOk()).toBe(true);
    expect(stt.stt).toHaveBeenCalledTimes(1);
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 1, turnInputs: 1 });
  });

  it("fails a voice batch with no speech-to-text configured as auth, writing no user row", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, VOICE);

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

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

      const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

      expect(prepared).toEqual(err({ kind }));
      await expect(preparationRowCounts(db)).resolves.toMatchObject({ turnInputs: 0 });
    },
  );

  it("fails as auth when the turn's route has no usable configuration", async () => {
    const prep = await turnPreparation(tx);
    prep.deps.resolveProvider = () => Promise.reject(new ProviderConfigError("no secret"));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(err({ kind: "auth" }));
  });

  it("returns turn_failed for a failed turn, writing nothing", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    await failTurn(prep.conversationId, turnId);

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "turn_failed" }));
    expect(prep.countTokens).not.toHaveBeenCalled();
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 0 });
  });

  it("fails a turn whose rows were deleted before its user row rows_deleted, writing no row", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    await db.delete(inboundMessages);

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "turn_failed" }));
    expect(await tx((trx) => store.getTurn(trx, turnId))).toMatchObject({
      status: "failed",
      failureKind: "rows_deleted",
    });
    expect(prep.countTokens).not.toHaveBeenCalled();
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 0 });
  });

  it("leaves open a turn another attempt gave its user row before this one found its rows deleted", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    // After this attempt reads the turn, with no user row: the other attempt
    // prepares it, then the channel's rows are deleted.
    let overlapped = false;
    const runInTx: Transactor = async (cb) => {
      const result = await prep.deps.runInTx(cb);
      if (!overlapped) {
        overlapped = true;
        await prepareTurn(prep.deps, { turnId, generation: 0 });
        await db.delete(inboundMessages);
      }
      return result;
    };

    const prepared = await prepareTurn({ ...prep.deps, runInTx }, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    expect(await readOpenTurn(tx, turnId)).toMatchObject({ status: "open" });
  });

  it("returns a completed turn's stored decision", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    await prepareTurn(prep.deps, { turnId, generation: 0 });
    await completeTurn(prep, turnId);

    await expect(prepareTurn(prep.deps, { turnId, generation: 0 })).resolves.toEqual(
      ok({ kind: "prepared", voice: false }),
    );
  });

  it("throws for a completed turn with no stored inputs, which only persistTurn completes", async () => {
    const base = new DrizzleAgentStore();
    const prep = await turnPreparation(tx, {
      agentStore: {
        ...base,
        insertOrRecoverTurnInputs: () => Promise.reject(new Error("connection lost")),
      },
    });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    await expect(prepareTurn(prep.deps, { turnId, generation: 0 })).rejects.toThrow(
      "connection lost",
    );
    await completeTurn(prep, turnId);

    await expect(prepareTurn(prep.deps, { turnId, generation: 0 })).rejects.toThrow(
      "completed unprepared",
    );
  });

  it("returns the stored decision when the turn completed while it was building", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    // While this attempt counts, the other prepares the turn and it completes.
    prep.countTokens.mockImplementationOnce(async () => {
      expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      await completeTurn(prep, turnId);
      return 100;
    });

    await expect(prepareTurn(prep.deps, { turnId, generation: 0 })).resolves.toEqual(
      ok({ kind: "prepared", voice: false }),
    );
  });

  it("returns the stored decision when the turn completed between its view and its freeze", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    // The other attempt freezes its own decision; the turn completes on it.
    const other = () =>
      prepareTurn(
        {
          ...prep.deps,
          agentStore: {
            ...prep.deps.agentStore,
            insertOrRecoverTurnInputs: (trx, id, inputs) =>
              store.insertOrRecoverTurnInputs(trx, id, { ...inputs, voiceMode: true }),
          },
        },
        { turnId, generation: 0 },
      );
    // This attempt's view is settled once it reads its epoch's row; the other
    // runs before its next transaction, the freeze's.
    let viewSettled = false;
    const runInTx: Transactor = async (cb) => {
      if (viewSettled) {
        viewSettled = false;
        expectOk(await other());
        await completeTurn(prep, turnId);
      }
      return tx(cb);
    };
    const agentStore = {
      ...prep.deps.agentStore,
      findSystemPromptSnapshot: (...args: Parameters<typeof store.findSystemPromptSnapshot>) => {
        viewSettled = true;
        return store.findSystemPromptSnapshot(...args);
      },
    };

    const prepared = await prepareTurn(
      { ...prep.deps, runInTx, agentStore },
      { turnId, generation: 0 },
    );

    expect(prepared).toEqual(ok({ kind: "prepared", voice: true }));
    expect((await tx((trx) => store.getTurn(trx, turnId)))?.status).toBe("completed");
  });

  it("returns what the rows hold when its last build is superseded by another attempt's freeze", async () => {
    const prep = await turnPreparation(tx);
    const photo = "inbound/photo.jpg";
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, [
      { type: "image", path: photo, mediaType: "image/jpeg" },
    ]);
    // The first two builds find the photo they sent rejected at their freeze.
    let rejectAtFreeze = false;
    const rejecting = Object.assign(new DrizzleTransportStore(), {
      listRejectedAttachmentOriginals: async (
        ...args: Parameters<DrizzleTransportStore["listRejectedAttachmentOriginals"]>
      ) => {
        if (!rejectAtFreeze) return transportStore.listRejectedAttachmentOriginals(...args);
        rejectAtFreeze = false;
        return [...args[1]];
      },
    });
    // The third build counts while the other attempt prepares the turn.
    let counts = 0;
    prep.countTokens.mockImplementation(async () => {
      counts += 1;
      if (counts <= 2) rejectAtFreeze = true;
      if (counts === 3) expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      return 100;
    });

    const prepared = await prepareTurn(
      { ...prep.deps, transportStore: rejecting },
      { turnId, generation: 0 },
    );

    // Its three builds' counts and the other's.
    expect(counts).toBe(4);
    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
  });

  it("throws for a turn its last build leaves unsettled", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, [
      { type: "image", path: "inbound/photo.jpg", mediaType: "image/jpeg" },
    ]);
    // Every build finds the photo it sent rejected at its freeze.
    let rejectAtFreeze = false;
    const rejecting = Object.assign(new DrizzleTransportStore(), {
      listRejectedAttachmentOriginals: async (
        ...args: Parameters<DrizzleTransportStore["listRejectedAttachmentOriginals"]>
      ) => {
        if (!rejectAtFreeze) return transportStore.listRejectedAttachmentOriginals(...args);
        rejectAtFreeze = false;
        return [...args[1]];
      },
    });
    prep.countTokens.mockImplementation(async () => {
      rejectAtFreeze = true;
      return 100;
    });

    await expect(
      prepareTurn({ ...prep.deps, transportStore: rejecting }, { turnId, generation: 0 }),
    ).rejects.toThrow("still unprepared after 3 builds");
    expect(prep.countTokens).toHaveBeenCalledTimes(3);
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ turnInputs: 0 });
  });
});

describe("prepareTurn's compaction", () => {
  it("fails as auth when the summarization model has no usable route, settling no epoch", async () => {
    const prep = await turnPreparation(tx);
    await db.update(profiles).set({ summarizationModel: "summarizer" });
    const base = prep.deps.resolveProvider;
    prep.deps.resolveProvider = (model) =>
      model === "summarizer" ? Promise.reject(new ProviderConfigError("no key")) : base(model);
    await seedRows(tx, prep, HISTORY);
    prep.countTokens.mockResolvedValue(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(err({ kind: "auth" }));
    expect(prep.chat).not.toHaveBeenCalled();
    await expect(preparationRowCounts(db)).resolves.toMatchObject({
      snapshots: 0,
      turnContexts: 0,
      turnInputs: 0,
    });
  });

  it("fails as billing when the count after the summary is refused", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET).mockRejectedValueOnce(httpError(402));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(err({ kind: "billing" }));
    await expect(preparationRowCounts(db)).resolves.toMatchObject({
      snapshots: 0,
      turnInputs: 0,
    });
  });

  it.each([
    { batchSource: "scheduled", site: "fork" },
    { batchSource: "pipeline", site: "stage" },
  ] as const)(
    "counts the mismatches of a $batchSource turn's summarization under $site",
    async ({ batchSource, site }) => {
      const mismatch = { type: "thinking_dropped", reason: "prefix_binding_mismatch" } as const;
      const prep = await turnPreparation(tx);
      await seedRows(tx, prep, HISTORY);
      prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
      prep.chat.mockResolvedValueOnce({
        ...summaryResponse("the earlier discussion", "end_turn"),
        inputTransformations: [{ ...mismatch, path: "messages[0]" }],
      });
      const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
      // The turn's class alone: `prepareTurn` loads a chat row, never a stage's prompt.
      await db.update(turns).set({ batchSource }).where(eq(turns.id, turnId));
      const add = vi.spyOn(promptServerMismatches, "add");

      try {
        expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));

        expect(add.mock.calls).toEqual([[1, { ...mismatch, site }]]);
      } finally {
        add.mockRestore();
      }
    },
  );

  it("falls through to truncation when the summarization call itself fails", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    prep.countTokens.mockResolvedValue(OVER_BUDGET);
    prep.chat.mockRejectedValue(httpError(503));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared.isOk()).toBe(true);
    const inputs = await tx((trx) => store.getTurnInputs(trx, turnId));
    expect(inputs?.pins.viewRewrite).toMatchObject({ summary: null });
  });

  it("logs its own failure line with the kind, status and first count only", async () => {
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");
    const child = logger.child<string>({});
    const childWarn = vi.spyOn(child, "warn");
    const childInfo = vi.spyOn(child, "info");
    const childError = vi.spyOn(child, "error");
    vi.spyOn(logger, "child").mockReturnValue(child);
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const leaky = Object.assign(new Error("echo: question 4"), { status: 503 });
    prep.countTokens.mockResolvedValue(OVER_BUDGET);
    prep.chat.mockRejectedValueOnce(leaky);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET).mockRejectedValueOnce(httpError(402));
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    await prepareTurn(prep.deps, { turnId, generation: 0 });

    const logged = JSON.stringify(
      [
        ...warn.mock.calls,
        ...error.mock.calls,
        ...childWarn.mock.calls,
        ...childInfo.mock.calls,
        ...childError.mock.calls,
      ],
      (_key, value: unknown) =>
        value instanceof Error ? { message: value.message, cause: String(value.cause) } : value,
    );
    expect(logged).toContain("summarization failed");
    expect(logged).not.toContain("echo");
    expect(childWarn).toHaveBeenCalledWith(
      { kind: "billing", status: 402, firstCount: false },
      "the turn's preparation failed",
    );
    vi.restoreAllMocks();
  });

  it("builds over a summary another attempt stored before this one's summarization call", async () => {
    const prep = await turnPreparation(tx);
    const ids = await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    // The other attempt commits its summary while this one counts.
    prep.countTokens.mockImplementationOnce(async () => {
      await tx((trx) =>
        store.insertOrRecoverSummary(trx, {
          conversationId: prep.conversationId,
          summary: "the other attempt's summary",
          throughMessageId: expectDefined(ids[2], "cutoff"),
          messagesSummarized: 3,
          model: "claude-haiku-4-5",
          source: "turn",
        }),
      );
      return OVER_BUDGET;
    });

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared.isOk()).toBe(true);
    expect(prep.chat).not.toHaveBeenCalled();
    await expect(tx((trx) => store.getTurnInputs(trx, turnId))).resolves.toMatchObject({
      pins: { compactionCutoff: ids[2], viewRewrite: null },
    });
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ summaries: 1, snapshots: 1 });
  });

  it("returns the inputs another attempt froze before this one's summarization call", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    let frozenByOther = false;
    prep.countTokens.mockImplementationOnce(async () => {
      // The other attempt runs to the end while this one counts.
      await prepareTurn(prep.deps, { turnId, generation: 0 });
      frozenByOther = true;
      return OVER_BUDGET;
    });

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(frozenByOther).toBe(true);
    expect(prep.chat).not.toHaveBeenCalled();
    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
  });
});

describe("prepareTurn beside an attempt that prepares the turn", () => {
  /**
   * Run `other` while this attempt's first count is in flight, then answer
   * that count with `count`; returns how many counts were made by then.
   */
  function overlapAtFirstCount(
    prep: TurnPreparation,
    other: () => Promise<unknown>,
    count: () => Promise<number>,
  ): () => number {
    let made = -1;
    prep.countTokens.mockImplementationOnce(async () => {
      await other();
      made = prep.countTokens.mock.calls.length;
      return count();
    });
    return () => made;
  }

  it("abandons its compaction, counting nothing more, when the other froze first", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    const madeByThen = overlapAtFirstCount(
      prep,
      () => prepareTurn(prep.deps, { turnId, generation: 0 }),
      async () => {
        // Any count after this one is refused.
        prep.countTokens.mockRejectedValue(httpError(402));
        return OVER_BUDGET;
      },
    );

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    expect(prep.chat).not.toHaveBeenCalled();
    expect(prep.countTokens).toHaveBeenCalledTimes(madeByThen());
  });

  it("freezes the voice decision of the turn context the other stored", async () => {
    const stt = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "spoken words" }) };
    const prep = await turnPreparation(tx, {
      voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt })),
    });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, VOICE);
    // The other attempt decides against voice, stores its turn context, and
    // dies before its inputs.
    const other = () =>
      prepareTurn(
        {
          ...prep.deps,
          deliveryRouter: voiceRouter(false),
          agentStore: {
            ...prep.deps.agentStore,
            insertOrRecoverTurnInputs: () => Promise.reject(new Error("connection lost")),
          },
        },
        { turnId, generation: 0 },
      ).catch(() => undefined);
    overlapAtFirstCount(prep, other, async () => 100);

    const prepared = await prepareTurn(
      { ...prep.deps, deliveryRouter: voiceRouter(true) },
      { turnId, generation: 0 },
    );

    const turn = await readOpenTurn(tx, turnId);
    const context = await tx((trx) =>
      store.getTurnContext(trx, expectDefined(turn.userMessageId, "user row")),
    );
    expect(context?.context.voiceMode).toBe(false);
    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    await expect(tx((trx) => store.getTurnInputs(trx, turnId))).resolves.toMatchObject({
      voiceMode: false,
    });
  });

  it("marks nothing rejected for a refusal that lands after the other prepared the turn", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, [
      { type: "image", path: "inbound/photo.jpg", mediaType: "image/jpeg" },
    ]);
    overlapAtFirstCount(
      prep,
      () => prepareTurn(prep.deps, { turnId, generation: 0 }),
      () => Promise.reject(httpError(400)),
    );

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    await expect(
      tx((trx) => transportStore.listRejectedAttachmentOriginals(trx, ["inbound/photo.jpg"])),
    ).resolves.toEqual([]);
  });
});

describe("prepareTurn after another attempt settled the turn", () => {
  it("writes no turn context for a turn that failed while it ran, leaving the next turn's view", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const stale = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    const next: { turn: { turnId: string; sent: string } | null } = { turn: null };
    // While the stale attempt counts, its turn fails and the next turn is
    // prepared over its user row, which has no turn context.
    prep.countTokens.mockImplementationOnce(async () => {
      await failTurn(prep.conversationId, stale);
      const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 6");
      expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      next.turn = { turnId, sent: await rebuiltBytes(prep, turnId) };
      return 100;
    });

    const prepared = await prepareTurn(prep.deps, { turnId: stale, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "turn_failed" }));
    const { turnId, sent } = expectDefined(next.turn, "the next turn");
    await expect(rebuiltBytes(prep, turnId)).resolves.toBe(sent);
    const staleRow = (await tx((trx) => store.getTurn(trx, stale)))?.userMessageId ?? null;
    await expect(
      tx((trx) => store.getTurnContext(trx, expectDefined(staleRow, "stale user row"))),
    ).resolves.toBeUndefined();
  });

  it("keeps the origin the other froze the turn under, once the profile changed class", async () => {
    const prep = await turnPreparation(tx);
    await moveToClass(tx, prep, "sealed");
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    const voiceResolver = async () => {
      expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      await moveToClass(tx, prep, "open");
      return undefined;
    };

    expectOk(await prepareTurn({ ...prep.deps, voiceResolver }, { turnId, generation: 0 }));

    const { userMessageId } = await readOpenTurn(tx, turnId);
    const origin = await tx((trx) =>
      store.getTurnOriginByMessage(trx, expectDefined(userMessageId, "user row")),
    );
    expect(origin).toEqual({ kind: "class", name: "sealed" });
  });

  it("stores no summary and counts nothing more after the other froze during its summarization call", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    let countsByThen = -1;
    prep.chat.mockImplementationOnce(async () => {
      expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      countsByThen = prep.countTokens.mock.calls.length;
      return summaryResponse("the stale attempt's summary", "end_turn");
    });
    const warnings = spyWarnings();

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    expect(prep.countTokens).toHaveBeenCalledTimes(countsByThen);
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ summaries: 0 });
    // Its stop is no summarization failure.
    expect(warnings.messages()).not.toContain(
      "summarization failed, falling through to truncation",
    );
    warnings.restore();
  });

  it("stores no summary when the other froze during the count after its summary", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET).mockImplementationOnce(async () => {
      expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      return 100;
    });
    const warnings = spyWarnings();

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    expect(prep.chat).toHaveBeenCalledTimes(1);
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ summaries: 0 });
    // The refused write is no persistence failure.
    expect(warnings.messages()).not.toContain(
      "failed to persist conversation summary, continuing the turn",
    );
    warnings.restore();
  });

  it("recalls nothing and reports no recall failure once the other prepared the turn", async () => {
    const prep = await turnPreparation(tx);
    await db.update(profiles).set({ autoRecall: "always" });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    // The other attempt prepares the turn while this one resolves its targets.
    let ran = false;
    const deliveryRouter = {
      resolveReplyTargets: async () => {
        if (!ran) {
          ran = true;
          expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
        }
        return [{ sessionId: "s", voice: false, batch: true }];
      },
    };
    const warnings = spyWarnings();

    const prepared = await prepareTurn({ ...prep.deps, deliveryRouter }, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    // The other attempt's recall only.
    expect(prep.deps.memory.recall).toHaveBeenCalledTimes(1);
    expect(warnings.messages()).not.toContain(
      "auto-recall failed, proceeding without recalled context",
    );
    warnings.restore();
  });

  it("returns the prepared turn, not auth, when it finds no speech-to-text after the other prepared", async () => {
    const stt = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "spoken words" }) };
    const prep = await turnPreparation(tx, {
      voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt })),
    });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, VOICE);
    // The stale attempt reads no speech-to-text, after the other prepared the turn with it.
    const staleVoice = async () => {
      expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      return undefined;
    };

    const prepared = await prepareTurn(
      { ...prep.deps, voiceResolver: staleVoice },
      { turnId, generation: 0 },
    );

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
  });

  it("builds again over a rejection that lands after its view loaded", async () => {
    const prep = await turnPreparation(tx);
    const photo = "inbound/photo.jpg";
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, [
      { type: "image", path: photo, mediaType: "image/jpeg" },
    ]);
    // While this attempt counts the view it loaded with the photo, the other's
    // first count is refused and it marks the photo rejected.
    prep.countTokens.mockImplementationOnce(async () => {
      prep.countTokens.mockRejectedValueOnce(httpError(400));
      expect(await prepareTurn(prep.deps, { turnId, generation: 0 })).toEqual(
        err({ kind: "bad_request" }),
      );
      return 100;
    });

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: false }));
    await expect(
      tx((trx) => transportStore.listRejectedAttachmentOriginals(trx, [photo])),
    ).resolves.toEqual([photo]);
    // The view it froze sends the placeholder, as every rebuild renders it.
    const lastCount = JSON.stringify(prep.countTokens.mock.calls.at(-1));
    expect(lastCount).not.toContain('"type":"image"');
    await expect(rebuiltBytes(prep, turnId)).resolves.toBe(
      JSON.stringify(prep.countTokens.mock.calls.at(-1)?.[0].messages),
    );
  });
});

describe("prepareTurn's catch", () => {
  it("surfaces an unrelated throw that follows a recorded failure", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    // The count after the summary fails and compaction's catch swallows it;
    // the catch's own log line then throws.
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET).mockRejectedValueOnce(httpError(503));
    const warn = vi.spyOn(logger, "warn").mockImplementation((...args: unknown[]) => {
      if (args.includes("summarization failed, falling through to truncation")) {
        throw new Error("log sink down");
      }
    });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 5");

    try {
      await expect(prepareTurn(prep.deps, { turnId, generation: 0 })).rejects.toThrow(
        "log sink down",
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe("prepareTurn's delivery", () => {
  it("opens no stream: it reads the targets' voice capability and pushes nothing", async () => {
    const stt = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "spoken words" }) };
    const prep = await turnPreparation(tx, {
      voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt })),
    });
    prep.deliveryRouter.resolveReplyTargets = vi
      .fn()
      .mockResolvedValue([{ sessionId: "s", voice: true, batch: true }]);
    await seedRows(tx, prep, HISTORY);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, VOICE);

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "prepared", voice: true }));
    expect(prep.chat).toHaveBeenCalledTimes(1);
    expect(prep.deliveryRouter.prepareIteration).not.toHaveBeenCalled();
    expect(prep.deliveryRouter.prepareAppend).not.toHaveBeenCalled();
  });

  it("keeps the voice decision the stored turn context records on a re-run", async () => {
    const stt = { name: "openai", stt: vi.fn().mockResolvedValue({ text: "spoken words" }) };
    const base = new DrizzleAgentStore();
    const prep = await turnPreparation(tx, {
      voiceResolver: mockVoiceResolver(mockVoiceBundle({ stt })),
      agentStore: {
        ...base,
        insertOrRecoverTurnInputs: vi
          .fn(base.insertOrRecoverTurnInputs)
          .mockRejectedValueOnce(new Error("connection lost")),
      },
    });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, VOICE);
    // The first attempt sees a voice-capable session, stores its turn context, and dies.
    await expect(
      prepareTurn({ ...prep.deps, deliveryRouter: voiceRouter(true) }, { turnId, generation: 0 }),
    ).rejects.toThrow("connection lost");

    const retried = await prepareTurn(
      { ...prep.deps, deliveryRouter: voiceRouter(false) },
      { turnId, generation: 0 },
    );

    expect(retried).toEqual(ok({ kind: "prepared", voice: true }));
    const turn = await readOpenTurn(tx, turnId);
    const context = await tx((trx) =>
      store.getTurnContext(trx, expectDefined(turn.userMessageId, "user row")),
    );
    expect(context?.context.voiceMode).toBe(true);
  });
});

describe("prepareTurn's refusals", () => {
  it("marks the turn's attachments rejected when its first count is a bad request", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, [
      { type: "image", path: "inbound/photo.jpg", mediaType: "image/jpeg" },
    ]);
    prep.countTokens.mockRejectedValueOnce(httpError(400));

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(err({ kind: "bad_request" }));
    await expect(
      tx((trx) => transportStore.listRejectedAttachmentOriginals(trx, ["inbound/photo.jpg"])),
    ).resolves.toEqual(["inbound/photo.jpg"]);
  });

  it("marks nothing for a bad request after the first count", async () => {
    const prep = await turnPreparation(tx);
    await seedRows(tx, prep, HISTORY);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, [
      { type: "image", path: "inbound/photo.jpg", mediaType: "image/jpeg" },
    ]);
    prep.countTokens.mockResolvedValueOnce(OVER_BUDGET).mockRejectedValueOnce(httpError(400));

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(err({ kind: "bad_request" }));
    await expect(
      tx((trx) => transportStore.listRejectedAttachmentOriginals(trx, ["inbound/photo.jpg"])),
    ).resolves.toEqual([]);
  });

  it("freezes nothing for a turn that failed while it was being prepared", async () => {
    const base = new DrizzleAgentStore();
    let executionKey: string | null = null;
    const prep = await turnPreparation(tx, {
      agentStore: {
        ...base,
        // The turn fails as its epoch is settled, before its inputs are stored.
        findSystemPromptSnapshot: async (trx, conversationId, openedBy) => {
          if (executionKey !== null) {
            const lock = await base.lockConversationForTurn(trx, conversationId);
            await base.failTurn(trx, expectDefined(lock, "lock"), executionKey, "internal");
            executionKey = null;
          }
          return base.findSystemPromptSnapshot(trx, conversationId, openedBy);
        },
      },
    });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    executionKey = (await readOpenTurn(tx, turnId)).executionKey;

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "turn_failed" }));
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ turnInputs: 0 });
  });

  it("freezes nothing for an attempt of the generation before a pause the turn resumed from while it built", async () => {
    const base = new DrizzleAgentStore();
    let pending: string | null = null;
    const prep = await turnPreparation(tx, {
      agentStore: {
        ...base,
        // The turn pauses and resumes as this attempt settles its epoch, before its inputs are stored.
        findSystemPromptSnapshot: async (trx, conversationId, openedBy) => {
          if (pending !== null) {
            const lock = expectDefined(
              await base.lockConversationForTurn(trx, conversationId),
              "lock",
            );
            await base.pauseTurn(trx, lock, pending, { reason: "timed_out", generation: 1 });
            await base.resumeTurn(trx, lock, pending, 1);
            pending = null;
          }
          return base.findSystemPromptSnapshot(trx, conversationId, openedBy);
        },
      },
    });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    pending = turnId;

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "turn_failed" }));
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ turnInputs: 0 });
    expect(expectOk(await prepareTurn(prep.deps, { turnId, generation: 1 }))).toMatchObject({
      kind: "prepared",
    });
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ turnInputs: 1 });
  });

  /** A runInTx that pauses and resumes the turn at generation 1 after the attempt's first read, then runs `then`. */
  function resumedAfterFirstRead(
    prep: TurnPreparation,
    turnId: string,
    then: () => Promise<unknown>,
  ): Transactor {
    let resumed = false;
    return async (cb) => {
      const result = await prep.deps.runInTx(cb);
      if (!resumed) {
        resumed = true;
        await tx(async (trx) => {
          const lock = expectDefined(
            await store.lockConversationForTurn(trx, prep.conversationId),
            "lock",
          );
          await store.pauseTurn(trx, lock, turnId, { reason: "timed_out", generation: 1 });
          await store.resumeTurn(trx, lock, turnId, 1);
        });
        await then();
      }
      return result;
    };
  }

  it("writes no user row for an attempt of the generation before a pause the turn resumed from", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    const runInTx = resumedAfterFirstRead(prep, turnId, async () => {});

    const prepared = await prepareTurn({ ...prep.deps, runInTx }, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "turn_failed" }));
    expect(await readOpenTurn(tx, turnId)).toMatchObject({ pauses: 1, userMessageId: null });
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 0 });
    expect(expectOk(await prepareTurn(prep.deps, { turnId, generation: 1 }))).toMatchObject({
      kind: "prepared",
    });
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 1 });
  });

  it("fails nothing for an attempt of the generation before a pause that finds the rows deleted after the resume", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    const runInTx = resumedAfterFirstRead(prep, turnId, () => db.delete(inboundMessages));

    const prepared = await prepareTurn({ ...prep.deps, runInTx }, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "turn_failed" }));
    expect(await readOpenTurn(tx, turnId)).toMatchObject({ status: "open", pauses: 1 });
  });

  it("builds nothing for an attempt of a generation the turn has resumed past", async () => {
    const prep = await turnPreparation(tx);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    await tx(async (trx) => {
      const lock = expectDefined(
        await store.lockConversationForTurn(trx, prep.conversationId),
        "lock",
      );
      await store.pauseTurn(trx, lock, turnId, { reason: "provider_unavailable", generation: 1 });
      await store.resumeTurn(trx, lock, turnId, 1);
    });

    const prepared = await prepareTurn(prep.deps, { turnId, generation: 0 });

    expect(prepared).toEqual(ok({ kind: "turn_failed" }));
    await expect(preparationRowCounts(db)).resolves.toMatchObject({ messages: 0, turnInputs: 0 });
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

describe("prepareTurn when memory recall doesn't work", () => {
  async function prepareRecalling(over: Partial<PrepareTurnDeps>) {
    const prep = await turnPreparation(tx, over);
    await db.update(profiles).set({ autoRecall: "always" });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
    const [stored] = await db.select().from(turnContexts);
    return { prep, stored: expectDefined(stored, "the turn's context") };
  }

  it("tells the model when the recall failed", async () => {
    const memory = mockMemoryProvider({
      recall: vi.fn().mockRejectedValue(new Error("hindsight down")),
    });
    const { stored } = await prepareRecalling({ memory });
    expect(stored.context.recallUnavailable).toBe(true);
    expect(stored.rendered).toContain(RECALL_UNAVAILABLE);
  });

  it("makes no recall while it is known to be down, counts the turn and tells the model", async () => {
    const failures = vi.spyOn(memoryRecallFailures, "add");
    onTestFinished(() => failures.mockRestore());
    const { prep, stored } = await prepareRecalling({ recallAvailable: () => false });
    expect(prep.deps.memory.recall).not.toHaveBeenCalled();
    expect(failures).toHaveBeenCalledTimes(1);
    expect(stored.rendered).toContain(RECALL_UNAVAILABLE);
  });

  it("says nothing about recall to a profile that doesn't use it", async () => {
    const prep = await turnPreparation(tx, { recallAvailable: () => false });
    await db.update(profiles).set({ autoRecall: "off" });
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "question 1");
    expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
    const [stored] = await db.select().from(turnContexts);
    expect(expectDefined(stored, "the turn's context").context).not.toHaveProperty(
      "recallUnavailable",
    );
  });
});

describe("prepareTurn after a scheduled skill's result", () => {
  const SENT = { status: "sent" } as const;

  async function placing(over: Parameters<typeof turnPreparation>[1]) {
    const prep = await turnPreparation(tx, over);
    const conversation = expectDefined(
      await tx((trx) => store.getConversation(trx, prep.conversationId)),
      "conversation",
    );
    const place = (text: string, outcome: SkillRunMessageOutcome | null) =>
      seedSkillResult(tx, {
        userId: conversation.userId,
        profileId: conversation.profileId,
        conversationId: prep.conversationId,
        text,
        outcome,
      });
    const prepare = async (question: string) => {
      const turnId = await admitScheduledTurn(db, tx, prep.conversationId, question);
      expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));
      return turnId;
    };
    return { prep, place, prepare };
  }

  it("tells the next turn what the user was sent, and no later one again", async () => {
    const { prep, place, prepare } = await placing({});
    const id = await place("USD 1.17 for 1 GBP", SENT);

    const turnId = await prepare("and in euros?");

    const bytes = await rebuiltBytes(prep, turnId);
    expect(bytes).toContain("USD 1.17 for 1 GBP");
    expect(bytes).toContain("and in euros?");
    const [stored] = await db.select().from(turnContexts);
    expect(expectDefined(stored, "the turn's context").context.skillResultIds).toEqual([id]);

    await completeTurn(prep, turnId);
    const later = await prepare("thanks");
    expect((await rebuiltBytes(prep, later)).split("USD 1.17 for 1 GBP")).toHaveLength(2);
  });

  it("counts the results it has no room for, and no later turn brings them back", async () => {
    const { prep, place, prepare } = await placing({});
    for (let i = 0; i < SKILL_RESULTS_SHOWN + 2; i++) await place(`rate ${i};`, SENT);

    const turnId = await prepare("and in euros?");

    const bytes = await rebuiltBytes(prep, turnId);
    expect(bytes).toContain("2 earlier ones aren't shown here.");
    expect(bytes).not.toContain("rate 1;");
    expect(bytes).toContain("rate 2;");
    await completeTurn(prep, turnId);
    const later = await prepare("thanks");
    expect((await rebuiltBytes(prep, later)).split(SKILL_RESULTS_HEADER)).toHaveLength(2);
  });

  it("marks none on a retry after the context was stored, so one sent since comes next", async () => {
    const writes = spiedWrites();
    writes.spies.insertOrRecoverTurnInputs.mockRejectedValueOnce(new Error("connection lost"));
    const { prep, place, prepare } = await placing({ agentStore: writes.agentStore });
    const sending = await place("late rate", null);
    for (let i = 0; i < SKILL_RESULTS_SHOWN + 1; i++) await place(`rate ${i};`, SENT);
    const turnId = await admitScheduledTurn(db, tx, prep.conversationId, "and in euros?");
    await expect(prepareTurn(prep.deps, { turnId, generation: 0 })).rejects.toThrow(
      "connection lost",
    );
    await db
      .update(skillRunMessages)
      .set({ status: "sent" })
      .where(eq(skillRunMessages.id, sending));

    expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));

    await completeTurn(prep, turnId);
    const later = await rebuiltBytes(prep, await prepare("thanks"));
    expect(later).toContain("late rate");
  });

  it("prepares the same bytes again when the turn's preparation is retried", async () => {
    const { prep, place, prepare } = await placing({});
    await place("USD 1.17", SENT);
    const turnId = await prepare("and in euros?");
    const first = await rebuiltBytes(prep, turnId);
    // One that lands between the attempts waits for the next turn.
    await place("USD 1.18", SENT);

    expectOk(await prepareTurn(prep.deps, { turnId, generation: 0 }));

    expect(await rebuiltBytes(prep, turnId)).toBe(first);
  });
});
