import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation, seedSession } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { openPipelineTurn } from "../../test/turn-preparation.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { inboundMessages, replyDeliveries } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, messages, turns } from "../store/schema.js";
import { admitWake } from "./admit-wake.js";
import { completeTurn, type TurnCompletionHook } from "./complete-turn.js";
import { recordTurnUserMessage } from "./record-turn-user-message.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const agentStore = new DrizzleAgentStore();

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

async function scheduledInbound(conv: Seeded): Promise<string> {
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${crypto.randomUUID()}`,
      conversationId: conv.conversationId,
      content: "fire",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  return expectDefined(row, "inbound row").id;
}

async function coolDown(conv: Seeded, lastErroredAt: string): Promise<void> {
  await db
    .update(conversations)
    .set({ cooldownState: { lastErroredAt, cooldownSeconds: 60, consecutiveFailures: 1 } })
    .where(eq(conversations.id, conv.conversationId));
}

/** Admit the pending rows under `runId`'s key, returning the turn id. */
async function admit(conv: Seeded, runId: string): Promise<string> {
  const admitted = await admitWake(
    {
      runInTx: tx,
      turnStore: agentStore,
      owedEvents: new DrizzleOwedEventStore(),
      relay: { wake: async () => undefined },
    },
    {
      conversationId: conv.conversationId,
      executionKey: `inngest:${runId}`,
      wake: { origin: "window", triggerInboundId: null },
    },
  );
  const admission = admitted._unsafeUnwrap();
  assertKind(admission, "admitted");
  const [cursor] = admission.turn.rows.map((row) => row.id).slice(-1);
  await recordTurnUserMessage(
    { runInTx: tx, turnStore: agentStore, transcriptStore: agentStore },
    {
      conversationId: conv.conversationId,
      turnId: admission.turn.id,
      generation: 0,
      row: {
        ...conv.stamp,
        content: "fire",
        lastInboundMessageId: expectDefined(cursor, "cursor"),
      },
    },
  );
  return admission.turn.id;
}

function deps() {
  const relay = { wake: vi.fn().mockResolvedValue(undefined) };
  return {
    relay,
    deps: {
      runInTx: tx,
      turnStore: agentStore,
      transcriptStore: agentStore,
      deliveryStore: new DrizzleTransportStore(),
      relay,
      owedEvents: new DrizzleOwedEventStore(),
      onCompleted: async () => null,
    },
  };
}

function args(
  conv: Seeded,
  turnId: string,
  cursor: string,
  rows: Parameters<typeof completeTurn>[1]["deliveries"]["rows"],
) {
  return {
    conversationId: conv.conversationId,
    turnId,
    reply: () => ({
      ...conv.stamp,
      lastInboundMessageId: cursor,
      lastMessageOutputTokens: 1,
      messages: [{ role: "assistant" as const, content: "reply" }],
    }),
    deliveries: { ownerWorkflowId: "run-1", rows },
  };
}

describe("completeTurn", () => {
  it("writes the reply, answers the rows and clears the epoch the turn probed", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    const epoch = new Date(Date.now() - 600_000).toISOString();
    await coolDown(conv, epoch);
    const turnId = await admit(conv, "run-1");
    const { deps: d, relay } = deps();

    const outcome = (await completeTurn(d, args(conv, turnId, row, [])))._unsafeUnwrap();

    assertKind(outcome, "completed");
    const [turn] = await db.select().from(turns);
    expect(turn).toMatchObject({
      status: "completed",
      replyMessageId: outcome.replyMessageId,
      settlementWake: "none",
    });
    const [inbound] = await db.select().from(inboundMessages);
    expect(inbound).toMatchObject({ batchStatus: "answered", turnId });
    const [conversation] = await db.select().from(conversations);
    expect(conversation?.cooldownState).toBeNull();
    expect(await db.select().from(owedEvents)).toEqual([]);
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("completes a pipeline turn, keeping the conversation's cooldown", async () => {
    const conv = await seedConversation(tx);
    const epoch = new Date(Date.now() - 600_000).toISOString();
    await coolDown(conv, epoch);
    const { id: turnId, inboundIds } = await openPipelineTurn(db, tx, conv.conversationId);
    const cursor = expectDefined(inboundIds[0], "the prompt row");
    await recordTurnUserMessage(
      { runInTx: tx, turnStore: agentStore, transcriptStore: agentStore },
      {
        conversationId: conv.conversationId,
        turnId,
        generation: 0,
        row: { ...conv.stamp, content: "stage prompt", lastInboundMessageId: cursor },
      },
    );

    const outcome = (
      await completeTurn(deps().deps, args(conv, turnId, cursor, []))
    )._unsafeUnwrap();

    assertKind(outcome, "completed");
    const [conversation] = await db.select().from(conversations);
    expect(conversation?.cooldownState?.lastErroredAt).toBe(epoch);
    expect(await db.select().from(owedEvents)).toEqual([]);
  });

  it("keeps a newer cooldown epoch", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    await coolDown(conv, new Date(Date.now() - 600_000).toISOString());
    const turnId = await admit(conv, "run-1");
    const newer = new Date().toISOString();
    await coolDown(conv, newer);
    const { deps: d } = deps();

    const outcome = (await completeTurn(d, args(conv, turnId, row, [])))._unsafeUnwrap();

    assertKind(outcome, "completed");
    const [conversation] = await db.select().from(conversations);
    expect(conversation?.cooldownState?.lastErroredAt).toBe(newer);
  });

  it("records the settlement wake for deferred rows in its transaction, then wakes the relay", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    const turnId = await admit(conv, "run-1");
    await scheduledInbound(conv);
    // A second wake while the turn is open defers the new row to it.
    await admitWake(
      {
        runInTx: tx,
        turnStore: agentStore,
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: async () => undefined },
      },
      {
        conversationId: conv.conversationId,
        executionKey: "inngest:run-2",
        wake: { origin: "window", triggerInboundId: null },
      },
    );
    const { deps: d, relay } = deps();

    await completeTurn(d, args(conv, turnId, row, []));

    const [owed] = await db.select().from(owedEvents);
    expect(owed).toMatchObject({
      eventId: `turn-settled-${turnId}`,
      event: {
        name: "inbound/ready",
        data: {
          conversationId: conv.conversationId,
          triggerInboundId: null,
          origin: "settlement",
          turnId,
        },
      },
    });
    const [turn] = await db.select().from(turns);
    expect(turn?.settlementWake).toBe("owed");
    expect(relay.wake).toHaveBeenCalledOnce();
  });

  it("records the reply's delivery rows on the reply, with their owner", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    const turnId = await admit(conv, "run-1");
    const session = await seedSession(tx, conv.conversationId);
    const { deps: d } = deps();

    const outcome = (
      await completeTurn(
        d,
        args(conv, turnId, row, [
          { sessionId: session, part: "text", status: "streamed" },
          { sessionId: session, part: "voice", status: "owed" },
        ]),
      )
    )._unsafeUnwrap();

    assertKind(outcome, "completed");
    const recorded = await db
      .select({
        replyMessageId: replyDeliveries.replyMessageId,
        ownerWorkflowId: replyDeliveries.ownerWorkflowId,
        part: replyDeliveries.part,
        status: replyDeliveries.status,
      })
      .from(replyDeliveries);
    expect(recorded).toEqual([
      {
        replyMessageId: outcome.replyMessageId,
        ownerWorkflowId: "run-1",
        part: "text",
        status: "streamed",
      },
      {
        replyMessageId: outcome.replyMessageId,
        ownerWorkflowId: "run-1",
        part: "voice",
        status: "owed",
      },
    ]);
  });

  it("returns the stored reply on a re-run after the commit, writing nothing", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    const turnId = await admit(conv, "run-1");
    const session = await seedSession(tx, conv.conversationId);
    const rows = [{ sessionId: session, part: "text", status: "owed" }] as const;
    const { deps: d } = deps();
    const first = (await completeTurn(d, args(conv, turnId, row, rows)))._unsafeUnwrap();
    assertKind(first, "completed");

    const rerun = (await completeTurn(d, args(conv, turnId, row, rows)))._unsafeUnwrap();

    expect(rerun).toEqual({
      kind: "already_completed",
      replyMessageId: first.replyMessageId,
      asker: null,
    });
    // The user row and one reply, and one delivery row.
    expect(await db.select().from(messages)).toHaveLength(2);
    expect(await db.select().from(replyDeliveries)).toHaveLength(1);
  });

  it("gives the asker the turn in its commit, and reads the verdict back on a re-run", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    const turnId = await admit(conv, "run-1");
    const onCompleted = vi
      .fn<TurnCompletionHook>()
      .mockImplementationOnce(async (trx) => {
        expect((await agentStore.getTurn(trx, turnId))?.status).toBe("completed");
        return { kind: "first" };
      })
      .mockResolvedValueOnce({ kind: "read back" });
    const d = { ...deps().deps, onCompleted };

    const first = (await completeTurn(d, args(conv, turnId, row, [])))._unsafeUnwrap();
    const rerun = (await completeTurn(d, args(conv, turnId, row, [])))._unsafeUnwrap();

    expect([first.asker, rerun.asker]).toEqual([{ kind: "first" }, { kind: "read back" }]);
    const turn = { turnId, conversationId: conv.conversationId, batchSource: "scheduled" };
    expect(onCompleted.mock.calls.map(([, completed]) => completed)).toEqual([
      { ...turn, commit: { kind: "now", ending: expect.any(Function) } },
      { ...turn, commit: { kind: "earlier" } },
    ]);
  });

  it("completes nothing when the asker's part throws", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    const turnId = await admit(conv, "run-1");
    const onCompleted = async () => {
      throw new Error("connection terminated");
    };

    await expect(
      completeTurn({ ...deps().deps, onCompleted }, args(conv, turnId, row, [])),
    ).rejects.toThrow("connection terminated");

    expect((await tx((trx) => agentStore.getTurn(trx, turnId)))?.status).toBe("open");
    expect(await db.select().from(messages)).toHaveLength(1);
  });

  it("writes nothing for a turn that failed, and says so", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    const turnId = await admit(conv, "run-1");
    const session = await seedSession(tx, conv.conversationId);
    await tx(async (trx) => {
      const locked = expectDefined(
        await agentStore.lockConversationForTurn(trx, conv.conversationId),
        "locked conversation",
      );
      await agentStore.failTurn(trx, locked, "inngest:run-1", "internal");
    });
    const { deps: d } = deps();

    const outcome = await completeTurn(
      d,
      args(conv, turnId, row, [{ sessionId: session, part: "text", status: "owed" }]),
    );

    expect(outcome._unsafeUnwrapErr()).toEqual({ kind: "turn_failed" });
    expect(await db.select().from(replyDeliveries)).toEqual([]);
    const rows = await db.select().from(messages);
    expect(rows.map((row) => row.role)).toEqual(["user"]);
    const [inbound] = await db.select().from(inboundMessages);
    expect(inbound?.batchStatus).toBe("pending");
  });
});
