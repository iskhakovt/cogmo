import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import { messages, turnOrigins, turns } from "../store/schema.js";
import { admitWake } from "./admit-wake.js";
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

/** A pending scheduled row admitted into an open turn; returns the row and the turn. */
async function admitted(conv: Seeded): Promise<{ row: string; turnId: string }> {
  const [inserted] = await db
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
  const row = expectDefined(inserted, "inbound row").id;
  const admission = (
    await admitWake(
      {
        runInTx: tx,
        turnStore: agentStore,
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: async () => undefined },
      },
      {
        conversationId: conv.conversationId,
        executionKey: "inngest:run-1",
        wake: { origin: "window", triggerInboundId: null },
      },
    )
  )._unsafeUnwrap();
  assertKind(admission, "admitted");
  return { row, turnId: admission.turn.id };
}

function record(conv: Seeded, turnId: string, cursor: string, generation = 0) {
  return recordTurnUserMessage(
    { runInTx: tx, turnStore: agentStore, transcriptStore: agentStore },
    {
      conversationId: conv.conversationId,
      turnId,
      generation,
      origin: { kind: "class", name: "sealed" },
      row: { ...conv.stamp, content: "fire", lastInboundMessageId: cursor },
    },
  );
}

describe("recordTurnUserMessage", () => {
  it("writes one user row and names it on the turn; a re-run returns it", async () => {
    const conv = await seedConversation(tx);
    const { row, turnId } = await admitted(conv);

    const first = (await record(conv, turnId, row))._unsafeUnwrap();
    const rerun = (await record(conv, turnId, row))._unsafeUnwrap();

    expect(rerun).toEqual(first);
    const rows = await db.select().from(messages);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first.userMessageId,
      role: "user",
      lastInboundMessageId: row,
      firstInboundMessageId: null,
    });
    const [turn] = await db.select().from(turns);
    expect(turn?.userMessageId).toBe(first.userMessageId);
    expect(await db.select().from(turnOrigins)).toEqual([
      expect.objectContaining({
        conversationId: conv.conversationId,
        turnCursor: row,
        origin: "class",
        profileClass: "sealed",
      }),
    ]);
  });

  it("writes nothing for a turn that failed before its user row", async () => {
    const conv = await seedConversation(tx);
    const { row, turnId } = await admitted(conv);
    await tx(async (trx) => {
      const locked = expectDefined(
        await agentStore.lockConversationForTurn(trx, conv.conversationId),
        "locked conversation",
      );
      await agentStore.failTurn(trx, locked, "inngest:run-1", "internal");
    });

    const outcome = await record(conv, turnId, row);

    expect(outcome._unsafeUnwrapErr()).toEqual({ kind: "turn_settled" });
    expect(await db.select().from(turnOrigins)).toEqual([]);
    expect(await db.select().from(messages)).toEqual([]);
  });

  it("writes nothing for a writer of the generation before a pause the turn resumed from", async () => {
    const conv = await seedConversation(tx);
    const { row, turnId } = await admitted(conv);
    await tx(async (trx) => {
      const locked = expectDefined(
        await agentStore.lockConversationForTurn(trx, conv.conversationId),
        "locked conversation",
      );
      await agentStore.pauseTurn(trx, locked, turnId, { reason: "auth", generation: 1 });
      await agentStore.resumeTurn(trx, locked, turnId, 1);
    });

    const late = await record(conv, turnId, row, 0);

    expect(late._unsafeUnwrapErr()).toEqual({ kind: "turn_settled" });
    expect(await db.select().from(messages)).toEqual([]);
    expect((await record(conv, turnId, row, 1)).isOk()).toBe(true);
  });
});
