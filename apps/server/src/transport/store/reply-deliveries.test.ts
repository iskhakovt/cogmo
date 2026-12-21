import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { messages } from "../../agent/store/schema.js";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation, seedSession } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleReplyDeliveryStore, type NewReplyDelivery } from "./reply-deliveries.js";
import { channelSessions, replyDeliveries } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleReplyDeliveryStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const rejected = (statement: Promise<unknown>) =>
  statement.then(
    () => null,
    (error: unknown) => error,
  );

/** A conversation with an assistant reply and two sessions. */
async function seedReply() {
  const conv = await seedConversation(tx);
  const [reply] = await db
    .insert(messages)
    .values({
      ...conv.stamp,
      conversationId: conv.conversationId,
      role: "assistant",
      content: "reply",
      lastInboundMessageId: crypto.randomUUID(),
      outputTokens: 1,
    })
    .returning({ id: messages.id });
  return {
    replyMessageId: expectDefined(reply, "reply row").id,
    first: await seedSession(tx, conv.conversationId),
    second: await seedSession(tx, conv.conversationId),
  };
}

function insert(replyMessageId: string, deliveries: ReadonlyArray<NewReplyDelivery>) {
  return tx((trx) =>
    store.insertReplyDeliveries(trx, { replyMessageId, ownerWorkflowId: "run-1", deliveries }),
  );
}

async function only(sessionId: string) {
  const rows = await db
    .select()
    .from(replyDeliveries)
    .where(eq(replyDeliveries.sessionId, sessionId));
  return expectDefined(rows[0], `the row of ${sessionId}`);
}

describe("DrizzleReplyDeliveryStore", () => {
  it("records each row with its owner, and lists a reply's owed rows, text first", async () => {
    const { replyMessageId, first, second } = await seedReply();
    await insert(replyMessageId, [
      { sessionId: first, part: "text", status: "streamed" },
      { sessionId: first, part: "voice", status: "owed" },
      { sessionId: second, part: "text", status: "owed" },
      { sessionId: second, part: "voice", status: "skipped", reason: "no_text" },
    ]);

    const owed = await tx((trx) => store.listOwedReplyDeliveries(trx, replyMessageId));

    expect(owed.map(({ sessionId, part }) => ({ sessionId, part }))).toEqual([
      { sessionId: second, part: "text" },
      { sessionId: first, part: "voice" },
    ]);
    expect(owed.every((row) => row.ownerWorkflowId === "run-1" && row.reason === null)).toBe(true);
    const skipped = await db
      .select({ status: replyDeliveries.status, reason: replyDeliveries.reason })
      .from(replyDeliveries)
      .where(eq(replyDeliveries.status, "skipped"));
    expect(skipped).toEqual([{ status: "skipped", reason: "no_text" }]);
  });

  it("lists every session's text row before any voice row, each part in row order", async () => {
    const { replyMessageId, first, second } = await seedReply();
    await insert(replyMessageId, [
      { sessionId: first, part: "text", status: "owed" },
      { sessionId: first, part: "voice", status: "owed" },
      { sessionId: second, part: "text", status: "owed" },
      { sessionId: second, part: "voice", status: "owed" },
    ]);

    const owed = await tx((trx) => store.listOwedReplyDeliveries(trx, replyMessageId));

    expect(owed.map(({ sessionId, part }) => [sessionId, part])).toEqual([
      [first, "text"],
      [second, "text"],
      [first, "voice"],
      [second, "voice"],
    ]);
  });

  it("settles an owed row once; a second settle reads stale, an unknown id not_found", async () => {
    const { replyMessageId, first } = await seedReply();
    await insert(replyMessageId, [{ sessionId: first, part: "text", status: "owed" }]);
    const { id } = await only(first);

    const settled = await tx((trx) => store.settleReplyDelivery(trx, id, { status: "delivered" }));
    const again = await tx((trx) =>
      store.settleReplyDelivery(trx, id, { status: "failed", reason: "out_of_attempts" }),
    );
    const unknown = await tx((trx) =>
      store.settleReplyDelivery(trx, crypto.randomUUID(), { status: "delivered" }),
    );

    expect(settled).toEqual({ kind: "transitioned" });
    expect(again).toEqual({ kind: "stale", status: "delivered" });
    expect(unknown).toEqual({ kind: "not_found" });
    expect(await tx((trx) => store.getReplyDelivery(trx, id))).toMatchObject({
      status: "delivered",
      reason: null,
    });
  });

  it.each([
    [{ status: "skipped", reason: "refused" }],
    [{ status: "skipped", reason: "no_text" }],
    [{ status: "failed", reason: "out_of_attempts" }],
  ] as const)("settles an owed row %o with its reason", async (to) => {
    const { replyMessageId, first } = await seedReply();
    await insert(replyMessageId, [{ sessionId: first, part: "voice", status: "owed" }]);
    const { id } = await only(first);

    expect(await tx((trx) => store.settleReplyDelivery(trx, id, to))).toEqual({
      kind: "transitioned",
    });
    expect(await only(first)).toMatchObject(to);
  });

  it.each(["streamed", "skipped"] as const)("never settles a row recorded %s", async (status) => {
    const { replyMessageId, first } = await seedReply();
    await insert(replyMessageId, [
      status === "skipped"
        ? { sessionId: first, part: "text", status, reason: "no_text" }
        : { sessionId: first, part: "text", status },
    ]);
    const { id } = await only(first);

    expect(await tx((trx) => store.settleReplyDelivery(trx, id, { status: "delivered" }))).toEqual({
      kind: "stale",
      status,
    });
  });

  it("refuses a second row for one reply, session and part", async () => {
    const { replyMessageId, first } = await seedReply();
    await insert(replyMessageId, [{ sessionId: first, part: "text", status: "owed" }]);

    expectPgError(
      await rejected(insert(replyMessageId, [{ sessionId: first, part: "text", status: "owed" }])),
      "23505",
      "uq_reply_deliveries_reply_session_part",
    );
  });

  it("deletes a session's rows with the session", async () => {
    const { replyMessageId, first, second } = await seedReply();
    await insert(replyMessageId, [
      { sessionId: first, part: "text", status: "owed" },
      { sessionId: second, part: "text", status: "owed" },
    ]);

    await db.delete(channelSessions).where(eq(channelSessions.id, first));

    const left = await db.select({ sessionId: replyDeliveries.sessionId }).from(replyDeliveries);
    expect(left).toEqual([{ sessionId: second }]);
  });

  describe("constraints, written past the store", () => {
    it.each([
      ["skipped", "NULL"],
      ["failed", "NULL"],
      ["owed", "'refused'"],
      ["streamed", "'no_text'"],
      ["delivered", "'out_of_attempts'"],
      ["failed", "'refused'"],
      ["skipped", "'out_of_attempts'"],
    ])("refuses %s with reason %s", async (status, reason) => {
      const { replyMessageId, first } = await seedReply();

      expectPgError(
        await rejected(
          db.execute(sql`
            INSERT INTO reply_deliveries (reply_message_id, owner_workflow_id, session_id, part, status, reason)
            VALUES (${replyMessageId}, 'run-1', ${first}, 'text', ${sql.raw(`'${status}'`)}, ${sql.raw(reason)})`),
        ),
        "23514",
        "chk_reply_deliveries_reason",
      );
    });

    it("refuses a row for a message that doesn't exist", async () => {
      const { first } = await seedReply();

      expectPgError(
        await rejected(
          insert(crypto.randomUUID(), [{ sessionId: first, part: "text", status: "owed" }]),
        ),
        "23503",
        "reply_deliveries_reply_message_id_messages_id_fk",
      );
    });
  });
});
