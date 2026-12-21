import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transaction, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { admitScheduledTurn, completeWithReply } from "../../test/turn-preparation.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { INTERRUPT_NOTICE_BLOCK } from "../handle-message/replay-interrupted-turn.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, messages, turns } from "../store/schema.js";
import { recordTurnUserMessage } from "./record-turn-user-message.js";
import { type StopTurnDeps, type StopTurnRead, stopTurn } from "./stop-turn.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const owedEventStore = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

type Seeded = Awaited<ReturnType<typeof seedConversation>>;

const stamps: Pick<StopTurnDeps["transcriptStore"], "getMessageStamp"> = {
  getMessageStamp: async (trx: Transaction, messageId: string) => {
    const [row] = await trx
      .select({ profileId: messages.profileId, model: messages.model })
      .from(messages)
      .where(eq(messages.id, messageId));
    return row;
  },
};

function deps(): StopTurnDeps & { relay: { wake: ReturnType<typeof vi.fn> } } {
  return {
    runInTx: tx,
    turnStore: store,
    transcriptStore: {
      insertMessages: (trx, params) => store.insertMessages(trx, params),
      getMessageStamp: stamps.getMessageStamp,
    },
    owedEvents: owedEventStore,
    relay: { wake: vi.fn(async () => undefined) },
  };
}

/** A held `user` turn over one inbound row, carrying a request as routing writes it. */
async function requestedTurn(conv: Seeded): Promise<string> {
  const turnId = await admitScheduledTurn(db, tx, conv.conversationId, "question");
  // Past the store: the request needs a `user` turn, which the fixture doesn't admit.
  await db
    .update(turns)
    .set({ batchSource: "user", interruptWakeId: `inbound-ready-${randomUUID()}` })
    .where(eq(turns.id, turnId));
  return turnId;
}

async function readTurn(turnId: string) {
  return expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
}

/** The turn's user row, stamped with a model no other row carries. */
async function writeUserRow(conv: Seeded, turnId: string): Promise<string> {
  const turn = await readTurn(turnId);
  const recorded = await recordTurnUserMessage(
    { runInTx: tx, turnStore: store, transcriptStore: store },
    {
      conversationId: conv.conversationId,
      turnId,
      generation: turn.pauses,
      row: {
        profileId: conv.profileId,
        model: "user-row-model",
        content: "question",
        lastInboundMessageId: expectDefined(turn.inboundIds[0], "inbound"),
      },
    },
  );
  return expectOk(recorded).userMessageId;
}

function args(conv: Seeded, turnId: string, read: StopTurnRead) {
  return { conversationId: conv.conversationId, turnId, generation: 0, read };
}

async function inboundRows(turnId: string) {
  const turn = await readTurn(turnId);
  return db
    .select({ batchStatus: inboundMessages.batchStatus, turnId: inboundMessages.turnId })
    .from(inboundMessages)
    .where(eq(inboundMessages.id, expectDefined(turn.inboundIds[0], "inbound")));
}

async function rowsOf(conv: Seeded) {
  return db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conv.conversationId))
    .orderBy(asc(messages.id));
}

describe("stopTurn", () => {
  it("releases a turn with no user row: failed released, its rows pending, the settlement wake owed", async () => {
    const conv = await seedConversation(tx);
    const turnId = await requestedTurn(conv);
    const d = deps();

    const stopped = await stopTurn(d, args(conv, turnId, { kind: "no_user_row" }));

    expect(expectOk(stopped)).toEqual({ kind: "stopped", verdict: { kind: "released" } });
    expect(await readTurn(turnId)).toMatchObject({
      status: "failed",
      failureKind: "released",
      settlementWake: "owed",
    });
    expect(await inboundRows(turnId)).toEqual([{ batchStatus: "pending", turnId: null }]);
    const owed = await db.select({ eventId: owedEvents.eventId }).from(owedEvents);
    expect(owed).toEqual([{ eventId: `turn-settled-${turnId}` }]);
    expect(d.relay.wake).toHaveBeenCalledTimes(1);
  });

  it("returns released on a replay of its release, writing nothing more", async () => {
    const conv = await seedConversation(tx);
    const turnId = await requestedTurn(conv);
    await stopTurn(deps(), args(conv, turnId, { kind: "no_user_row" }));
    const d = deps();

    const replayed = await stopTurn(d, args(conv, turnId, { kind: "no_user_row" }));

    expect(expectOk(replayed)).toEqual({ kind: "stopped", verdict: { kind: "released" } });
    expect(await db.select().from(owedEvents)).toHaveLength(1);
    expect(d.relay.wake).not.toHaveBeenCalled();
  });

  it("keeps a user row with no turn_inputs: a closing row stamped as the user row, no head, 0 output tokens", async () => {
    const conv = await seedConversation(tx);
    const turnId = await requestedTurn(conv);
    const userMessageId = await writeUserRow(conv, turnId);
    const d = deps();

    const stopped = await stopTurn(d, args(conv, turnId, { kind: "user_row", userMessageId }));

    expect(expectOk(stopped)).toEqual({ kind: "stopped", verdict: { kind: "interrupted" } });
    const [user, closing, ...more] = await rowsOf(conv);
    expect(more).toEqual([]);
    expect(user?.id).toBe(userMessageId);
    const reply = expectDefined(closing, "closing row");
    expect(reply).toMatchObject({
      role: "assistant",
      content: [INTERRUPT_NOTICE_BLOCK],
      profileId: conv.profileId,
      model: "user-row-model",
      transcriptHead: null,
      outputTokens: 0,
      inputTokens: null,
    });
    expect(await readTurn(turnId)).toMatchObject({
      status: "interrupted",
      replyMessageId: reply.id,
      settlementWake: "none",
    });
    expect(await inboundRows(turnId)).toEqual([{ batchStatus: "answered", turnId }]);
    expect(await db.select().from(owedEvents)).toEqual([]);
    expect(d.relay.wake).not.toHaveBeenCalled();
  });

  it("returns interrupted on a replay of its interrupt, writing no second closing row", async () => {
    const conv = await seedConversation(tx);
    const turnId = await requestedTurn(conv);
    const userMessageId = await writeUserRow(conv, turnId);
    await stopTurn(deps(), args(conv, turnId, { kind: "user_row", userMessageId }));

    const replayed = await stopTurn(
      deps(),
      args(conv, turnId, { kind: "user_row", userMessageId }),
    );

    expect(expectOk(replayed)).toEqual({ kind: "stopped", verdict: { kind: "interrupted" } });
    expect(await rowsOf(conv)).toHaveLength(2);
  });

  it("owes the settlement wake for rows deferred to the interrupted turn, and wakes the relay", async () => {
    const conv = await seedConversation(tx);
    const turnId = await requestedTurn(conv);
    const userMessageId = await writeUserRow(conv, turnId);
    const [deferred] = await db
      .insert(inboundMessages)
      .values({
        source: "scheduled",
        batchStatus: "pending",
        idempotencyKey: `scheduled:${randomUUID()}`,
        conversationId: conv.conversationId,
        content: "later",
        platformTs: new Date(),
      })
      .returning({ id: inboundMessages.id });
    await tx(async (trx) =>
      store.deferToTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, conv.conversationId), "lock"),
        turnId,
        [expectDefined(deferred, "deferred row").id],
      ),
    );
    const d = deps();

    expectOk(await stopTurn(d, args(conv, turnId, { kind: "user_row", userMessageId })));

    expect(await readTurn(turnId)).toMatchObject({ status: "interrupted", settlementWake: "owed" });
    const owed = await db.select({ eventId: owedEvents.eventId }).from(owedEvents);
    expect(owed).toEqual([{ eventId: `turn-settled-${turnId}` }]);
    expect(d.relay.wake).toHaveBeenCalledTimes(1);
  });

  it("returns terminal for a turn another writer completed, writing nothing", async () => {
    const conv = await seedConversation(tx);
    const turnId = await requestedTurn(conv);
    const userMessageId = await writeUserRow(conv, turnId);
    await completeWithReply(tx, conv, turnId, [{ type: "text", text: "Done." }]);

    const stopped = await stopTurn(deps(), args(conv, turnId, { kind: "user_row", userMessageId }));

    expect(expectOk(stopped)).toEqual({
      kind: "stopped",
      verdict: { kind: "terminal", status: "completed" },
    });
    expect(await rowsOf(conv)).toHaveLength(2);
  });

  it("returns terminal for a turn another writer failed, writing nothing", async () => {
    const conv = await seedConversation(tx);
    const turnId = await requestedTurn(conv);
    const { executionKey } = await readTurn(turnId);
    await tx(async (trx) =>
      store.failTurn(
        trx,
        expectDefined(await store.lockConversationForTurn(trx, conv.conversationId), "lock"),
        executionKey,
        "internal",
      ),
    );

    const stopped = await stopTurn(deps(), args(conv, turnId, { kind: "settled" }));

    expect(expectOk(stopped)).toEqual({
      kind: "stopped",
      verdict: { kind: "terminal", status: "failed" },
    });
    expect(await readTurn(turnId)).toMatchObject({ status: "failed", failureKind: "internal" });
    expect(await db.select().from(owedEvents)).toEqual([]);
  });

  it("returns rebuild, writing nothing, for a user row written after a read that found none", async () => {
    const conv = await seedConversation(tx);
    const turnId = await requestedTurn(conv);
    await writeUserRow(conv, turnId);

    const stopped = await stopTurn(deps(), args(conv, turnId, { kind: "no_user_row" }));

    expect(expectOk(stopped)).toEqual({ kind: "rebuild" });
    expect(await readTurn(turnId)).toMatchObject({ status: "open" });
    expect(await rowsOf(conv)).toHaveLength(1);
  });

  it("returns conversation_not_found for a conversation that doesn't exist", async () => {
    const stopped = await stopTurn(deps(), {
      conversationId: randomUUID(),
      turnId: randomUUID(),
      generation: 0,
      read: { kind: "no_user_row" },
    });
    expect(stopped.isErr() && stopped.error).toEqual({ kind: "conversation_not_found" });
  });

  it("reads and writes no cooldown on either arm", async () => {
    const cooldown = {
      lastErroredAt: "2026-10-01T08:00:00.000Z",
      cooldownSeconds: 60,
      consecutiveFailures: 1,
    };
    // Each turn probes the elapsed cooldown, which Complete would clear.
    const conv = await seedConversation(tx);
    await db
      .update(conversations)
      .set({ cooldownState: cooldown })
      .where(eq(conversations.id, conv.conversationId));
    const probing = async () => {
      const turnId = await requestedTurn(conv);
      await db
        .update(turns)
        .set({ probedCooldownEpoch: cooldown.lastErroredAt })
        .where(eq(turns.id, turnId));
      return turnId;
    };
    const released = await probing();
    expectOk(await stopTurn(deps(), args(conv, released, { kind: "no_user_row" })));
    const interrupted = await probing();
    const userMessageId = await writeUserRow(conv, interrupted);
    expectOk(await stopTurn(deps(), args(conv, interrupted, { kind: "user_row", userMessageId })));

    expect(await readTurn(interrupted)).toMatchObject({ status: "interrupted" });
    const states = await db
      .select({ cooldownState: conversations.cooldownState })
      .from(conversations);
    expect(states).toEqual([{ cooldownState: cooldown }]);
  });

  it("throws for a held turn that carries no request", async () => {
    const conv = await seedConversation(tx);
    const turnId = await admitScheduledTurn(db, tx, conv.conversationId, "question");
    await expect(stopTurn(deps(), args(conv, turnId, { kind: "no_user_row" }))).rejects.toThrow(
      "carries no request",
    );
  });

  it("throws for a held turn the read found terminal", async () => {
    const conv = await seedConversation(tx);
    const turnId = await requestedTurn(conv);
    const stopped = stopTurn(deps(), args(conv, turnId, { kind: "settled" }));
    await expect(stopped).rejects.toThrow("read terminal, then open");
  });
});
