/**
 * Admission over real stores (design/turn-batching.md → Admission): what a wake
 * admits, defers or skips given the rows and turns Postgres holds.
 */

import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { conversations, turns } from "../store/schema.js";
import { DrizzleTranscriptStore } from "../store/transcript.js";
import { DrizzleTurnStore } from "../store/turns.js";
import { type Admission, admitTurn, admitWake, type Wake } from "./admit-wake.js";

const IdRowsSchema = z.object({ rows: z.array(z.object({ id: z.string() })) });

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const turnStore = new DrizzleTurnStore();
const relay = { wake: vi.fn(async () => undefined) };
const deps = () => ({ runInTx: tx, turnStore, owedEvents: new DrizzleOwedEventStore(), relay });
const transcript = new DrizzleTranscriptStore();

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

/** Fresh ids in allocation order, as sequences hand them to concurrent inserts. */
async function allocate(count: number): Promise<string[]> {
  const { rows } = IdRowsSchema.parse(
    await db.execute(sql`SELECT uuidv7()::text AS id FROM generate_series(1, ${count})`),
  );
  return rows.map((row) => row.id).sort();
}

/** A pending chat inbound; a `user` one arrives on a session. */
async function inbound(
  conv: Seeded,
  source: "user" | "scheduled" | "pipeline",
  id?: string,
): Promise<string> {
  const session =
    source === "user"
      ? IdRowsSchema.parse(
          await db.execute(sql`
            WITH ch AS (
              INSERT INTO channels (type, credentials, identity_mode)
              VALUES ('web', '{}', 'fixed')
              ON CONFLICT DO NOTHING RETURNING id
            )
            INSERT INTO channel_sessions (channel_id, platform_address, conversation_id, status, receive)
            SELECT id, gen_random_uuid()::text, ${conv.conversationId}, 'active', 'routed'
            FROM (SELECT id FROM ch UNION ALL SELECT id FROM channels) AS c LIMIT 1
            RETURNING id::text
          `),
        ).rows[0]?.id
      : undefined;
  const [row] = await db
    .insert(inboundMessages)
    .values({
      ...(id !== undefined && { id }),
      source,
      batchStatus: source === "pipeline" ? "exempt" : "pending",
      ...(session === undefined
        ? { idempotencyKey: `${source}:${crypto.randomUUID()}` }
        : { channelSessionId: session }),
      conversationId: conv.conversationId,
      content: `from ${source}`,
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  if (row === undefined) throw new Error("no inbound row");
  return row.id;
}

async function message(conv: Seeded, role: "user" | "assistant", cursor: string): Promise<string> {
  const row = await tx((trx) =>
    transcript.insertMessage(trx, {
      conversationId: conv.conversationId,
      role,
      content: role,
      profileId: conv.profileId,
      model: "test-model",
      lastInboundMessageId: cursor,
      firstInboundMessageId: null,
    }),
  );
  return row.id;
}

/**
 * A turn that answered `ids` with a reply on their greatest id: its turn row,
 * its rows `answered`, and the user and assistant rows a reply leaves.
 */
async function answered(conv: Seeded, ids: ReadonlyArray<string>): Promise<void> {
  const cursor = expectDefined([...ids].sort().at(-1), "cursor");
  const user = await message(conv, "user", cursor);
  const reply = await message(conv, "assistant", cursor);
  const [turn] = await db
    .insert(turns)
    .values({
      executionKey: `inngest:answered-${cursor}`,
      conversationId: conv.conversationId,
      status: "completed",
      batchSource: "scheduled",
      inboundIds: [...ids],
      deferredIds: [],
      settlementWake: "none",
      probedCooldownEpoch: null,
      userMessageId: user,
      pauses: 0,
      replyMessageId: reply,
    })
    .returning({ id: turns.id });
  if (turn === undefined) throw new Error("no turn row");
  await db
    .update(inboundMessages)
    .set({ batchStatus: "answered", turnId: turn.id })
    .where(inArray(inboundMessages.id, [...ids]));
}

/** Complete the open turn `turnId` with a user row and a reply, as persist does. */
async function settle(conv: Seeded, turnId: string): Promise<void> {
  const user = await message(conv, "user", turnId);
  const reply = await message(conv, "assistant", turnId);
  await tx(async (trx) => {
    await turnStore.setTurnUserMessage(trx, turnId, 0, user);
    const locked = expectDefined(
      await turnStore.lockConversationForTurn(trx, conv.conversationId),
      "the conversation",
    );
    await turnStore.completeTurn(trx, locked, turnId, reply);
  });
}

async function setCooldown(conv: Seeded): Promise<void> {
  await db
    .update(conversations)
    .set({
      cooldownState: {
        lastErroredAt: new Date().toISOString(),
        cooldownSeconds: 3600,
        consecutiveFailures: 7,
      },
    })
    .where(eq(conversations.id, conv.conversationId));
}

/** Run `runId`'s admission; a window wake triggered by `trigger` unless `over` says otherwise. */
async function admit(
  conv: Seeded,
  runId: string,
  trigger: string | null,
  over?: Wake,
): Promise<Admission> {
  const result = await admitWake(deps(), {
    conversationId: conv.conversationId,
    executionKey: `inngest:${runId}`,
    wake: over ?? { origin: "window", triggerInboundId: trigger },
  });
  return result._unsafeUnwrap();
}

function ids(admission: Admission): string[] {
  assertKind(admission, "admitted");
  return admission.turn.rows.map((row) => row.id);
}

async function statusOf(id: string): Promise<string | undefined> {
  const [row] = await db
    .select({ status: inboundMessages.batchStatus })
    .from(inboundMessages)
    .where(eq(inboundMessages.id, id));
  return row?.status;
}

async function onlyTurn() {
  const [turn] = await db.select().from(turns);
  return expectDefined(turn, "the turn");
}

describe("admitWake", () => {
  it("is conversation_not_found for an unknown conversation", async () => {
    const result = await admitWake(deps(), {
      conversationId: crypto.randomUUID(),
      executionKey: "inngest:run-1",
      wake: { origin: "window", triggerInboundId: null },
    });
    expect(result._unsafeUnwrapErr()).toEqual({ kind: "conversation_not_found" });
  });

  it("admits a lower-id row that committed after a later row's turn answered", async () => {
    const conv = await seedConversation(tx);
    const [early, late] = await allocate(2);
    if (early === undefined || late === undefined) throw new Error("no ids");
    await inbound(conv, "scheduled", late);
    await answered(conv, [late]);
    // The row allocated first commits last.
    await inbound(conv, "scheduled", early);
    // A pipeline row is no chat row.
    await inbound(conv, "pipeline");

    expect(ids(await admit(conv, "run-2", early))).toEqual([early]);
  });

  it("admits one source class per batch, the oldest row's", async () => {
    const conv = await seedConversation(tx);
    const user = await inbound(conv, "user");
    const fire = await inbound(conv, "scheduled");

    expect(ids(await admit(conv, "run-1", fire))).toEqual([user]);
    expect(await onlyTurn()).toMatchObject({
      batchSource: "user",
      inboundIds: [user],
      deferredIds: [fire],
    });
  });

  it("admits no row twice: a second wake over the claimed row finds none, and one with a new row defers", async () => {
    const conv = await seedConversation(tx);
    const row = await inbound(conv, "scheduled");
    expect(ids(await admit(conv, "run-1", row))).toEqual([row]);

    // A failed run's retry or a re-fire over the same inbound, before any reply.
    expect(await admit(conv, "run-2", row)).toEqual({ kind: "none" });

    const next = await inbound(conv, "scheduled");
    const deferred = await admit(conv, "run-3", next);
    assertKind(deferred, "deferred");
    expect(await onlyTurn()).toMatchObject({
      id: deferred.turnId,
      status: "open",
      inboundIds: [row],
      deferredIds: [next],
    });
  });

  it("defers a wake's rows to the conversation's paused turn", async () => {
    const conv = await seedConversation(tx);
    const first = await inbound(conv, "scheduled");
    await admit(conv, "run-1", first);
    const paused = await onlyTurn();
    await tx(async (trx) => {
      const locked = expectDefined(
        await turnStore.lockConversationForTurn(trx, conv.conversationId),
        "the conversation",
      );
      assertKind(
        await turnStore.pauseTurn(trx, locked, paused.id, { reason: "auth", generation: 1 }),
        "paused",
      );
    });
    const next = await inbound(conv, "scheduled");

    expect(await admit(conv, "run-2", next)).toEqual({ kind: "deferred", turnId: paused.id });
    expect(await onlyTurn()).toMatchObject({ status: "paused", deferredIds: [next] });
  });

  describe("replay", () => {
    it("returns the recorded rows after a lost result, with an inbound arrived since", async () => {
      const conv = await seedConversation(tx);
      const first = await inbound(conv, "scheduled");
      await admit(conv, "run-1", first);
      const since = await inbound(conv, "scheduled");

      expect(ids(await admit(conv, "run-1", first))).toEqual([first]);
      expect(await statusOf(since)).toBe("pending");
    });

    it("is settled for a failed turn, claiming nothing", async () => {
      const conv = await seedConversation(tx);
      const first = await inbound(conv, "scheduled");
      await admit(conv, "run-1", first);
      await tx(async (trx) => {
        const locked = expectDefined(
          await turnStore.lockConversationForTurn(trx, conv.conversationId),
          "the conversation",
        );
        await turnStore.failTurn(trx, locked, "inngest:run-1", "internal");
      });

      expect(await admit(conv, "run-1", first)).toEqual({ kind: "settled" });
      expect((await onlyTurn()).status).toBe("failed");
      expect(await statusOf(first)).toBe("pending");
    });

    it("returns a paused turn's rows, as an open one's", async () => {
      const conv = await seedConversation(tx);
      const first = await inbound(conv, "scheduled");
      await admit(conv, "run-1", first);
      const turnId = (await onlyTurn()).id;
      await tx(async (trx) => {
        const locked = expectDefined(
          await turnStore.lockConversationForTurn(trx, conv.conversationId),
          "the conversation",
        );
        assertKind(
          await turnStore.pauseTurn(trx, locked, turnId, {
            reason: "billing",
            generation: 1,
          }),
          "paused",
        );
      });

      expect(ids(await admit(conv, "run-1", first))).toEqual([first]);
      expect((await onlyTurn()).status).toBe("paused");
    });

    it("is settled for a completed turn", async () => {
      const conv = await seedConversation(tx);
      const first = await inbound(conv, "scheduled");
      await admit(conv, "run-1", first);
      await settle(conv, (await onlyTurn()).id);

      expect(await admit(conv, "run-1", first)).toEqual({ kind: "settled" });
      expect(await statusOf(first)).toBe("answered");
    });

    it("returns the rows that are left when one was deleted", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv, "scheduled");
      const b = await inbound(conv, "scheduled");
      await admit(conv, "run-1", b);
      // Removing a channel deletes its inbound rows whatever their batch status.
      await db.delete(inboundMessages).where(eq(inboundMessages.id, a));

      expect(ids(await admit(conv, "run-1", b))).toEqual([b]);
    });

    it("fails the turn and admits nothing when every row was deleted", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv, "scheduled");
      await admit(conv, "run-1", a);
      await db.delete(inboundMessages).where(eq(inboundMessages.id, a));

      expect(await admit(conv, "run-1", a)).toEqual({ kind: "none" });
      expect(await onlyTurn()).toMatchObject({
        status: "failed",
        failureKind: "rows_deleted",
        settlementWake: "none",
      });
      expect(await db.select().from(owedEvents)).toEqual([]);
      expect(relay.wake).not.toHaveBeenCalled();
      // The conversation is free for its next arrival.
      const next = await inbound(conv, "scheduled");
      expect(ids(await admit(conv, "run-2", next))).toEqual([next]);
    });

    it("leaves open a turn with its user row when every row was deleted: a late attempt's replay", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv, "scheduled");
      await admit(conv, "run-1", a);
      const turnId = (await onlyTurn()).id;
      const user = await message(conv, "user", turnId);
      await tx((trx) => turnStore.setTurnUserMessage(trx, turnId, 0, user));
      await db.delete(inboundMessages).where(eq(inboundMessages.id, a));

      expect(ids(await admit(conv, "run-1", a))).toEqual([]);
      expect(await onlyTurn()).toMatchObject({ status: "open", userMessageId: user });
    });

    it("records the settlement wake an emptied turn owes its deferred rows, and wakes the relay", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv, "scheduled");
      await admit(conv, "run-1", a);
      const deferred = await inbound(conv, "scheduled");
      assertKind(await admit(conv, "run-2", deferred), "deferred");
      await db.delete(inboundMessages).where(eq(inboundMessages.id, a));

      expect(await admit(conv, "run-1", a)).toEqual({ kind: "none" });
      const turn = await onlyTurn();
      expect(turn).toMatchObject({
        status: "failed",
        failureKind: "rows_deleted",
        settlementWake: "owed",
      });
      const recorded = await db.select().from(owedEvents);
      expect(recorded.map((row) => row.eventId)).toEqual([`turn-settled-${turn.id}`]);
      expect(relay.wake).toHaveBeenCalledOnce();
      expect(await statusOf(deferred)).toBe("pending");
    });
  });

  it("sends no cooldown notice to a fire's wake that authorises an older user row", async () => {
    const conv = await seedConversation(tx);
    const user = await inbound(conv, "user");
    const fire = await inbound(conv, "scheduled");
    await setCooldown(conv);

    const admission = await admit(conv, "run-1", fire);

    assertKind(admission, "cooldown");
    expect(admission.notify).toBe(false);
    expect(await statusOf(user)).toBe("pending");

    // A user row's own window wake owes the notice.
    const own = await admit(conv, "run-2", user);
    assertKind(own, "cooldown");
    expect(own.notify).toBe(true);
  });

  describe("a window wake with no trigger row", () => {
    it("claims nothing in cooldown and sends no notice", async () => {
      const conv = await seedConversation(tx);
      const user = await inbound(conv, "user");
      await setCooldown(conv);

      const admission = await admit(conv, "run-1", null);

      assertKind(admission, "cooldown");
      expect(admission.notify).toBe(false);
      expect(await statusOf(user)).toBe("pending");
    });

    it("admits every pending user row once the cooldown is gone", async () => {
      const conv = await seedConversation(tx);
      const first = await inbound(conv, "user");
      const second = await inbound(conv, "user");

      expect(ids(await admit(conv, "run-1", null))).toEqual([first, second]);
    });
  });

  describe("a lapse wake, read as a window wake with no trigger row", () => {
    const lapse = { origin: "cooldown_lapse" } as const;

    it("claims nothing in cooldown and sends no notice", async () => {
      const conv = await seedConversation(tx);
      const user = await inbound(conv, "user");
      await setCooldown(conv);

      const admission = await admit(conv, "run-1", null, lapse);

      assertKind(admission, "cooldown");
      expect(admission.notify).toBe(false);
      expect(await statusOf(user)).toBe("pending");
    });

    it("admits every pending row of the oldest's class once the cooldown is gone", async () => {
      const conv = await seedConversation(tx);
      const first = await inbound(conv, "user");
      const second = await inbound(conv, "user");
      const fire = await inbound(conv, "scheduled");

      expect(ids(await admit(conv, "run-1", null, lapse))).toEqual([first, second]);
      expect((await onlyTurn()).deferredIds).toEqual([fire]);
    });
  });

  describe("settlement wake", () => {
    it("admits a settled turn's deferred rows once, and leaves a later row to its own wake", async () => {
      const conv = await seedConversation(tx);
      const first = await inbound(conv, "scheduled");
      await admit(conv, "run-1", first);
      const deferred = await inbound(conv, "scheduled");
      await admit(conv, "run-2", deferred);
      const open = await onlyTurn();
      await settle(conv, open.id);
      const later = await inbound(conv, "scheduled");
      const settlement = { origin: "settlement", turnId: open.id } as const;

      expect(ids(await admit(conv, "run-3", null, settlement))).toEqual([deferred]);
      expect(await statusOf(later)).toBe("pending");

      // A duplicate delivery: its Consume reads `stale`, so it authorises nothing.
      expect(await admit(conv, "run-4", null, settlement)).toEqual({ kind: "none" });
      expect(await statusOf(later)).toBe("pending");
    });

    it("spends its authority when it meets a cooldown", async () => {
      const conv = await seedConversation(tx);
      const first = await inbound(conv, "scheduled");
      await admit(conv, "run-1", first);
      const deferred = await inbound(conv, "scheduled");
      await admit(conv, "run-2", deferred);
      const settled = await onlyTurn();
      await settle(conv, settled.id);
      await setCooldown(conv);
      const settlement = { origin: "settlement", turnId: settled.id } as const;

      const admission = await admit(conv, "run-3", null, settlement);

      assertKind(admission, "cooldown");
      expect(admission.notify).toBe(false);
      const [after] = await db.select().from(turns).where(eq(turns.id, settled.id));
      expect(after?.settlementWake).toBe("consumed");
      expect(await statusOf(deferred)).toBe("pending");

      // Once the cooldown clears, a redelivery authorises nothing: the row waits for an arrival.
      await db
        .update(conversations)
        .set({ cooldownState: null })
        .where(eq(conversations.id, conv.conversationId));
      expect(await admit(conv, "run-4", null, settlement)).toEqual({ kind: "none" });
      expect(ids(await admit(conv, "run-5", deferred))).toEqual([deferred]);
    });

    it("admits an abandoned turn's own rows with its deferred ones, once", async () => {
      const conv = await seedConversation(tx);
      const own = await inbound(conv, "scheduled");
      await admit(conv, "run-1", own);
      const deferred = await inbound(conv, "scheduled");
      await admit(conv, "run-2", deferred);
      const abandoned = await onlyTurn();
      await tx(async (trx) => {
        const locked = expectDefined(
          await turnStore.lockConversationForTurn(trx, conv.conversationId),
          "the conversation",
        );
        await turnStore.failTurn(trx, locked, "inngest:run-1", "abandoned");
      });
      const later = await inbound(conv, "scheduled");
      const settlement = { origin: "settlement", turnId: abandoned.id } as const;

      expect(ids(await admit(conv, "run-3", null, settlement))).toEqual([own, deferred]);
      expect(await statusOf(later)).toBe("pending");
      // A duplicate delivery authorises nothing.
      expect(await admit(conv, "run-4", null, settlement)).toEqual({ kind: "none" });
    });

    it("drains a second source class after a Complete", async () => {
      const conv = await seedConversation(tx);
      const user = await inbound(conv, "user");
      const fire = await inbound(conv, "scheduled");
      await admit(conv, "run-1", user);
      const open = await onlyTurn();
      await settle(conv, open.id);

      const second = await admit(conv, "run-2", null, { origin: "settlement", turnId: open.id });

      expect(ids(second)).toEqual([fire]);
      assertKind(second, "admitted");
      expect(second.turn.batchSource).toBe("scheduled");
    });
  });
});

describe("admitTurn", () => {
  function admitTurnOf(conv: Seeded, runId: string, trigger: string | null) {
    return admitTurn(deps(), {
      conversationId: conv.conversationId,
      executionKey: `turn:${runId}`,
      wake: { origin: "window", triggerInboundId: trigger },
    });
  }

  it("returns the admitted turn by id, with its claim time", async () => {
    const conv = await seedConversation(tx);
    const row = await inbound(conv, "scheduled");

    const verdict = (await admitTurnOf(conv, "run-1", row))._unsafeUnwrap();

    const turn = await onlyTurn();
    expect(verdict).toEqual({
      kind: "admitted",
      turnId: turn.id,
      admittedAt: turn.createdAt.toISOString(),
    });
  });

  it("returns an open cooldown by its epoch, and whether the wake owes the notice", async () => {
    const conv = await seedConversation(tx);
    const user = await inbound(conv, "user");
    await setCooldown(conv);
    const [stored] = await db
      .select({ cooldownState: conversations.cooldownState })
      .from(conversations)
      .where(eq(conversations.id, conv.conversationId));

    expect((await admitTurnOf(conv, "run-1", user))._unsafeUnwrap()).toEqual({
      kind: "cooldown",
      notify: true,
      lastErroredAt: expectDefined(stored?.cooldownState, "the cooldown").lastErroredAt,
    });
  });

  it("passes none, deferred and settled through, and conversation_not_found as the error", async () => {
    const conv = await seedConversation(tx);
    expect((await admitTurnOf(conv, "run-1", null))._unsafeUnwrap()).toEqual({ kind: "none" });
    const row = await inbound(conv, "scheduled");
    assertKind((await admitTurnOf(conv, "run-2", row))._unsafeUnwrap(), "admitted");
    const next = await inbound(conv, "scheduled");
    expect((await admitTurnOf(conv, "run-3", next))._unsafeUnwrap()).toEqual({
      kind: "deferred",
      turnId: (await onlyTurn()).id,
    });
    await settle(conv, (await onlyTurn()).id);
    expect((await admitTurnOf(conv, "run-2", row))._unsafeUnwrap()).toEqual({ kind: "settled" });

    const gone = await admitTurn(deps(), {
      conversationId: crypto.randomUUID(),
      executionKey: "turn:run-4",
      wake: { origin: "window", triggerInboundId: null },
    });
    expect(gone._unsafeUnwrapErr()).toEqual({ kind: "conversation_not_found" });
  });
});
