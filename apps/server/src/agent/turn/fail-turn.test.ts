import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, turns } from "../store/schema.js";
import { admitWake } from "./admit-wake.js";
import { failTurn } from "./fail-turn.js";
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

const NOW = new Date("2026-09-25T08:14:00.000Z");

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

async function wake(conv: Seeded, runId: string) {
  return (
    await admitWake(
      { runInTx: tx, turnStore: agentStore },
      {
        conversationId: conv.conversationId,
        executionKey: `inngest:${runId}`,
        wake: { origin: "window", triggerInboundId: null },
      },
    )
  )._unsafeUnwrap();
}

function fail(conv: Seeded, runId: string) {
  return failTurn(
    { runInTx: tx, turnStore: agentStore, conversationStore: agentStore },
    { conversationId: conv.conversationId, executionKey: `inngest:${runId}`, now: NOW },
  );
}

async function cooldown(conv: Seeded) {
  const [row] = await db
    .select({ cooldownState: conversations.cooldownState })
    .from(conversations)
    .where(eq(conversations.id, conv.conversationId));
  return row?.cooldownState ?? null;
}

describe("failTurn", () => {
  it("fails the open turn, returns its rows and its deferred rows to pending, and arms the cooldown", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    assertKind(await wake(conv, "run-1"), "admitted");
    const deferred = await scheduledInbound(conv);
    assertKind(await wake(conv, "run-2"), "deferred");

    const outcome = (await fail(conv, "run-1"))._unsafeUnwrap();

    assertKind(outcome, "armed");
    expect(outcome.failedTurn).toBe(true);
    expect(outcome.state).toMatchObject({
      lastErroredAt: NOW.toISOString(),
      consecutiveFailures: 1,
    });
    expect(await cooldown(conv)).toEqual(outcome.state);
    const [turn] = await db.select().from(turns);
    // An internal Fail owes no settlement wake: the lapse admits the rows.
    expect(turn).toMatchObject({
      status: "failed",
      failureKind: "internal",
      settlementWake: "none",
    });
    const rows = await db.select().from(inboundMessages);
    expect(rows.map((r) => [r.id, r.batchStatus]).sort()).toEqual(
      [
        [row, "pending"],
        [deferred, "pending"],
      ].sort(),
    );
  });

  it("arms the cooldown for a run that admitted no turn", async () => {
    const conv = await seedConversation(tx);

    const outcome = (await fail(conv, "run-1"))._unsafeUnwrap();

    assertKind(outcome, "armed");
    expect(outcome.failedTurn).toBe(false);
    expect(await cooldown(conv)).toEqual(outcome.state);
  });

  it("arms nothing for a turn whose reply committed", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    const admitted = await wake(conv, "run-1");
    assertKind(admitted, "admitted");
    await recordTurnUserMessage(
      { runInTx: tx, turnStore: agentStore, transcriptStore: agentStore },
      {
        conversationId: conv.conversationId,
        turnId: admitted.turn.id,
        row: { ...conv.stamp, content: "fire", lastInboundMessageId: row },
      },
    );
    const reply = await tx((trx) =>
      agentStore.insertMessages(trx, {
        conversationId: conv.conversationId,
        ...conv.stamp,
        lastInboundMessageId: row,
        lastMessageOutputTokens: 1,
        messages: [{ role: "assistant", content: "reply" }],
      }),
    );
    await tx(async (trx) => {
      const locked = expectDefined(
        await agentStore.lockConversationForTurn(trx, conv.conversationId),
        "locked conversation",
      );
      await agentStore.completeTurn(trx, locked, admitted.turn.id, reply.id);
    });

    const outcome = (await fail(conv, "run-1"))._unsafeUnwrap();

    expect(outcome).toEqual({ kind: "settled", status: "completed" });
    expect(await cooldown(conv)).toBeNull();
    const [inbound] = await db.select().from(inboundMessages);
    expect(inbound?.batchStatus).toBe("answered");
  });

  it("arms nothing on a second Fail of the same turn", async () => {
    const conv = await seedConversation(tx);
    await scheduledInbound(conv);
    await wake(conv, "run-1");
    const first = (await fail(conv, "run-1"))._unsafeUnwrap();
    assertKind(first, "armed");

    const second = (await fail(conv, "run-1"))._unsafeUnwrap();

    expect(second).toEqual({ kind: "settled", status: "failed" });
    expect((await cooldown(conv))?.consecutiveFailures).toBe(1);
  });

  it("is an error for an unknown conversation", async () => {
    const outcome = await failTurn(
      { runInTx: tx, turnStore: agentStore, conversationStore: agentStore },
      { conversationId: crypto.randomUUID(), executionKey: "inngest:run-1", now: NOW },
    );

    expect(outcome._unsafeUnwrapErr()).toEqual({ kind: "conversation_not_found" });
  });
});
