import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation, seedSession } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages, replyDeliveries } from "../../transport/store/schema.js";
import { DrizzleConversationStore } from "./conversations.js";
import { turns } from "./schema.js";
import { DrizzleTranscriptStore } from "./transcript.js";
import { DrizzleTurnReconcileStore } from "./turn-reconcile.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleTurnReconcileStore();

type Seeded = Awaited<ReturnType<typeof seedConversation>>;
let seeded: Seeded | null = null;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  seeded = null;
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

/** A conversation; the first seeds the user and profile the rest share. */
async function conversation(): Promise<Seeded> {
  if (seeded === null) {
    seeded = await seedConversation(tx);
    return seeded;
  }
  const { userId, profileId } = seeded;
  const created = await tx((trx) =>
    new DrizzleConversationStore().createConversation(trx, { userId, profileId, isPrivate: true }),
  );
  return { ...seeded, conversationId: created.id };
}

/** An assistant row answering a fresh inbound. */
async function message(conv: Seeded): Promise<string> {
  const [inbound] = await db
    .insert(inboundMessages)
    .values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${randomUUID()}`,
      conversationId: conv.conversationId,
      content: "prompt",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  const cursor = expectDefined(inbound, "the inbound").id;
  const row = await tx((trx) =>
    new DrizzleTranscriptStore().insertMessage(trx, {
      conversationId: conv.conversationId,
      role: "assistant",
      content: "text",
      ...conv.stamp,
      lastInboundMessageId: cursor,
      firstInboundMessageId: null,
    }),
  );
  return row.id;
}

type TurnShape =
  | { status: "open" }
  | { status: "paused" }
  | { status: "completed"; settlementWake: "none" | "owed" | "consumed" }
  | { status: "failed"; settlementWake: "none" | "owed" | "consumed" }
  | { status: "interrupted"; settlementWake: "owed" };

/** A turn row written as the transitions leave it; returns its id and the reply's id. */
async function turn(
  conv: Seeded,
  shape: TurnShape,
): Promise<{ id: string; replyId: string | null }> {
  const held = shape.status === "open" || shape.status === "paused";
  const owes = !held && shape.settlementWake !== "none";
  const interrupted = shape.status === "interrupted";
  // An interrupted turn has its user row and reply, as a completed one does.
  const completed = shape.status === "completed" || interrupted;
  const userMessageId = completed ? await message(conv) : null;
  const replyId = completed ? await message(conv) : null;
  const [row] = await db
    .insert(turns)
    .values({
      executionKey: `handle-message:${randomUUID()}`,
      conversationId: conv.conversationId,
      status: shape.status,
      batchSource: "user",
      failureKind: shape.status === "failed" ? (owes ? "abandoned" : "internal") : null,
      inboundIds: [randomUUID()],
      // A completed or interrupted turn owes its wake for rows deferred to it.
      deferredIds: completed && owes ? [randomUUID()] : [],
      interruptWakeId: interrupted ? `inbound-ready-${randomUUID()}` : null,
      settlementWake: held ? "none" : shape.settlementWake,
      probedCooldownEpoch: null,
      userMessageId,
      replyMessageId: replyId,
      pauses: shape.status === "paused" ? 1 : 0,
      pauseReason: shape.status === "paused" ? "provider_unavailable" : null,
    })
    .returning({ id: turns.id });
  return { id: expectDefined(row, "the turn").id, replyId };
}

async function delivery(
  replyMessageId: string,
  sessionId: string,
  over: { status: "owed" | "delivered"; part: "text" | "voice"; createdAt?: Date },
): Promise<string> {
  const [row] = await db
    .insert(replyDeliveries)
    .values({
      replyMessageId,
      ownerWorkflowId: `handle-message:${randomUUID()}`,
      sessionId,
      part: over.part,
      status: over.status,
      ...(over.createdAt !== undefined && { createdAt: over.createdAt }),
    })
    .returning({ id: replyDeliveries.id });
  return expectDefined(row, "the delivery").id;
}

async function wakeOf(turnId: string): Promise<string> {
  const [row] = await db
    .select({ wake: sql<string>`${turns.settlementWake}::text` })
    .from(turns)
    .where(eq(turns.id, turnId));
  return expectDefined(row, "the turn").wake;
}

const FIRST = { afterId: null, limit: 10 };

describe("listHeldTurns", () => {
  it("reads open turns only, in id order, paged past the cursor", async () => {
    const a = await turn(await conversation(), { status: "open" });
    await turn(await conversation(), { status: "completed", settlementWake: "none" });
    await turn(await conversation(), { status: "failed", settlementWake: "none" });
    const b = await turn(await conversation(), { status: "open" });
    const c = await turn(await conversation(), { status: "open" });

    const all = await tx((trx) => store.listHeldTurns(trx, FIRST));
    expect(all.map((row) => row.turnId)).toEqual([a.id, b.id, c.id]);
    expect(all[0]).toMatchObject({ executionKey: expect.stringMatching(/^handle-message:/) });

    const first = await tx((trx) => store.listHeldTurns(trx, { afterId: null, limit: 2 }));
    expect(first.map((row) => row.turnId)).toEqual([a.id, b.id]);
    const rest = await tx((trx) => store.listHeldTurns(trx, { afterId: b.id, limit: 2 }));
    expect(rest.map((row) => row.turnId)).toEqual([c.id]);
  });
});

describe("listHeldTurns of a paused turn", () => {
  it("reads it beside the open ones, in id order", async () => {
    const open = await turn(await conversation(), { status: "open" });
    const paused = await turn(await conversation(), { status: "paused" });

    const all = await tx((trx) => store.listHeldTurns(trx, FIRST));
    expect(all.map((row) => row.turnId)).toEqual([open.id, paused.id]);
  });
});

describe("listOwedSettlementTurns", () => {
  it("reads terminal turns owing their wake, skipping a conversation that holds a turn", async () => {
    const completed = await turn(await conversation(), {
      status: "completed",
      settlementWake: "owed",
    });
    const abandoned = await turn(await conversation(), {
      status: "failed",
      settlementWake: "owed",
    });
    await turn(await conversation(), { status: "completed", settlementWake: "consumed" });
    await turn(await conversation(), { status: "completed", settlementWake: "none" });
    const busy = await conversation();
    await turn(busy, { status: "failed", settlementWake: "owed" });
    await turn(busy, { status: "open" });

    const owed = await tx((trx) => store.listOwedSettlementTurns(trx, FIRST));
    expect(owed.map((row) => row.turnId)).toEqual([completed.id, abandoned.id]);
    const rest = await tx((trx) =>
      store.listOwedSettlementTurns(trx, { afterId: completed.id, limit: 10 }),
    );
    expect(rest.map((row) => row.turnId)).toEqual([abandoned.id]);
  });
});

describe("listOwedTurnDeliveries", () => {
  it("reads owed rows of a turn's reply created after the bound, in id order", async () => {
    const conv = await conversation();
    const session = await seedSession(tx, conv.conversationId);
    const done = await turn(conv, { status: "completed", settlementWake: "none" });
    const replyId = expectDefined(done.replyId, "the reply");
    const text = await delivery(replyId, session, { status: "owed", part: "text" });
    const voice = await delivery(replyId, session, { status: "owed", part: "voice" });
    await delivery(replyId, await seedSession(tx, conv.conversationId), {
      status: "delivered",
      part: "text",
    });
    const old = await delivery(replyId, await seedSession(tx, conv.conversationId), {
      status: "owed",
      part: "text",
      createdAt: new Date(Date.now() - 2 * 86_400_000),
    });
    // A reply no turn persisted, such as a stage's.
    await delivery(await message(conv), session, { status: "owed", part: "text" });

    const createdAfter = new Date(Date.now() - 86_400_000);
    const owed = await tx((trx) => store.listOwedTurnDeliveries(trx, { ...FIRST, createdAfter }));
    expect(owed).toEqual([
      expect.objectContaining({
        deliveryId: text,
        conversationId: conv.conversationId,
        turnId: done.id,
        ownerWorkflowId: expect.stringMatching(/^handle-message:/),
      }),
      expect.objectContaining({ deliveryId: voice, turnId: done.id }),
    ]);
    const rest = await tx((trx) =>
      store.listOwedTurnDeliveries(trx, { afterId: text, limit: 10, createdAfter }),
    );
    expect(rest.map((row) => row.deliveryId)).toEqual([voice]);
    const older = await tx((trx) =>
      store.listOwedTurnDeliveries(trx, { ...FIRST, createdAfter: new Date(0) }),
    );
    expect(older.map((row) => row.deliveryId)).toContain(old);
  });
});

describe("listOwedSettlementTurns of an interrupted turn", () => {
  it("reads an interrupted turn owing its wake", async () => {
    const interrupted = await turn(await conversation(), {
      status: "interrupted",
      settlementWake: "owed",
    });

    const owed = await tx((trx) => store.listOwedSettlementTurns(trx, FIRST));
    expect(owed.map((row) => row.turnId)).toEqual([interrupted.id]);
  });
});

describe("listOwedSettlementTurns beside a paused turn", () => {
  it("skips a conversation whose held turn is paused", async () => {
    const busy = await conversation();
    await turn(busy, { status: "failed", settlementWake: "owed" });
    await turn(busy, { status: "paused" });

    expect(await tx((trx) => store.listOwedSettlementTurns(trx, FIRST))).toEqual([]);
  });
});

describe("redriveSettlementWake", () => {
  it("moves owed to redriven once, leaving the status", async () => {
    const owed = await turn(await conversation(), { status: "failed", settlementWake: "owed" });

    expect(await tx((trx) => store.redriveSettlementWake(trx, owed.id))).toEqual({
      kind: "redriven",
    });
    expect(await wakeOf(owed.id)).toBe("redriven");
    expect(await tx((trx) => store.redriveSettlementWake(trx, owed.id))).toEqual({
      kind: "stale",
    });
    const [row] = await db
      .select({ status: turns.status })
      .from(turns)
      .where(eq(turns.id, owed.id));
    expect(row?.status).toBe("failed");
  });

  it("is stale on a consumed or unowed wake, and on a conversation holding a turn", async () => {
    const consumed = await turn(await conversation(), {
      status: "completed",
      settlementWake: "consumed",
    });
    const none = await turn(await conversation(), { status: "completed", settlementWake: "none" });
    const busy = await conversation();
    const behind = await turn(busy, { status: "failed", settlementWake: "owed" });
    await turn(busy, { status: "open" });

    for (const { id } of [consumed, none, behind]) {
      expect(await tx((trx) => store.redriveSettlementWake(trx, id))).toEqual({ kind: "stale" });
    }
    expect(await wakeOf(consumed.id)).toBe("consumed");
    expect(await wakeOf(none.id)).toBe("none");
    expect(await wakeOf(behind.id)).toBe("owed");
  });

  it("is stale on a conversation whose held turn is paused", async () => {
    const busy = await conversation();
    const behind = await turn(busy, { status: "failed", settlementWake: "owed" });
    await turn(busy, { status: "paused" });

    expect(await tx((trx) => store.redriveSettlementWake(trx, behind.id))).toEqual({
      kind: "stale",
    });
    expect(await wakeOf(behind.id)).toBe("owed");
  });

  it("is not_found for an unknown turn", async () => {
    expect(await tx((trx) => store.redriveSettlementWake(trx, randomUUID()))).toEqual({
      kind: "not_found",
    });
  });
});
