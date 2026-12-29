import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { Database, Transaction, Transactor } from "../../db/index.js";
import { constraintNameOf, findPgErrorByCode } from "../../db/pg-errors.js";
import { seedConversation, seedSession } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { openPipelineTurn } from "../../test/turn-preparation.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleConversationStore } from "./conversations.js";
import { type TurnPauseReasonValue, turns } from "./schema.js";
import { DrizzleTranscriptStore } from "./transcript.js";
import { DrizzleTurnStore, type LockedConversation, type NewTurn } from "./turns.js";

const NowRowsSchema = z.object({ rows: z.array(z.object({ now: z.string() })) });

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleTurnStore();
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

async function inbound(
  conv: Seeded,
  source: "scheduled" | "pipeline" = "scheduled",
): Promise<string> {
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source,
      batchStatus: source === "pipeline" ? "exempt" : "pending",
      idempotencyKey: `${source}:${randomUUID()}`,
      conversationId: conv.conversationId,
      content: `prompt ${source}`,
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  if (row === undefined) throw new Error("no inbound row");
  return row.id;
}

/** A pending user inbound on a session of its own. */
async function userInbound(conv: Seeded): Promise<string> {
  const channelSessionId = await seedSession(tx, conv.conversationId);
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "user",
      batchStatus: "pending",
      channelSessionId,
      conversationId: conv.conversationId,
      content: "hello",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  return expectDefined(row, "the inbound").id;
}

async function message(conv: Seeded, role: "user" | "assistant", cursor: string): Promise<string> {
  return (
    await tx((trx) =>
      transcript.insertMessage(trx, {
        conversationId: conv.conversationId,
        role,
        content: role,
        ...conv.stamp,
        lastInboundMessageId: cursor,
        firstInboundMessageId: null,
      }),
    )
  ).id;
}

async function batchStatuses(ids: ReadonlyArray<string>): Promise<ReadonlyArray<unknown>> {
  const rows = await db
    .select({
      id: inboundMessages.id,
      status: inboundMessages.batchStatus,
      turnId: inboundMessages.turnId,
    })
    .from(inboundMessages)
    .orderBy(inboundMessages.id);
  return ids.map((id) => {
    const row = rows.find((r) => r.id === id);
    return row === undefined ? undefined : { status: row.status, turnId: row.turnId };
  });
}

function newTurn(over: Partial<NewTurn> & Pick<NewTurn, "inboundIds">): NewTurn {
  return {
    executionKey: `inngest:${randomUUID()}`,
    batchSource: "scheduled",
    deferredIds: [],
    probedCooldownEpoch: null,
    ...over,
  };
}

async function admit(conv: Seeded, over: Partial<NewTurn> & Pick<NewTurn, "inboundIds">) {
  return tx(async (trx) => store.admitTurn(trx, await lock(trx, conv), newTurn(over)));
}

/** The conversation write, as every transition's transaction opens. */
async function lock(trx: Transaction, conv: Seeded): Promise<LockedConversation> {
  return expectDefined(
    await store.lockConversationForTurn(trx, conv.conversationId),
    "the conversation",
  );
}

/** An open turn with a user row: ready to complete. */
async function openWithUserRow(conv: Seeded, inboundIds: ReadonlyArray<string>) {
  const turn = await admit(conv, { inboundIds });
  const userRow = await message(conv, "user", inboundIds.at(-1) ?? "");
  await tx((trx) => store.setTurnUserMessage(trx, turn.id, 0, userRow));
  return turn;
}

/** Pause the turn at `generation` behind the conversation write. */
async function pause(
  conv: Seeded,
  turnId: string,
  generation: number,
  reason: TurnPauseReasonValue = "provider_unavailable",
) {
  return tx(async (trx) =>
    store.pauseTurn(trx, await lock(trx, conv), turnId, { reason, generation }),
  );
}

async function resume(conv: Seeded, turnId: string, generation: number) {
  return tx(async (trx) => store.resumeTurn(trx, await lock(trx, conv), turnId, generation));
}

/** The stored `pause_reason`, read past the store. */
async function pauseReasonOf(turnId: string) {
  const [row] = await db
    .select({ pauseReason: turns.pauseReason })
    .from(turns)
    .where(eq(turns.id, turnId));
  return expectDefined(row, "the turn").pauseReason;
}

/** The SQLSTATE and constraint a raw write fails with, or null when it succeeds. */
async function failure(statement: ReturnType<typeof sql>): Promise<unknown> {
  const error = await db.execute(statement).then(
    () => null,
    (e: unknown) => e,
  );
  if (error === null) return null;
  const pg = findPgErrorByCode(error, ["23505", "23514"]);
  return pg === null ? error : { code: pg.code, constraint: constraintNameOf(pg) };
}

describe("DrizzleTurnStore", () => {
  describe("lockConversationForTurn", () => {
    it("returns the cooldown and the transaction's clock, and nothing for an unknown conversation", async () => {
      const conv = await seedConversation(tx);
      const state = {
        lastErroredAt: "2026-06-01T09:00:00.000Z",
        cooldownSeconds: 60,
        consecutiveFailures: 1,
      };
      await tx((trx) =>
        new DrizzleConversationStore().writeCooldownState(trx, conv.conversationId, state),
      );

      const locked = await tx(async (trx) => {
        const first = await store.lockConversationForTurn(trx, conv.conversationId);
        const { rows } = NowRowsSchema.parse(await trx.execute(sql`SELECT now()::text AS now`));
        return { first, dbNow: rows[0]?.now };
      });

      expect(locked.first?.cooldownState).toEqual(state);
      expect(locked.first?.now).toBeInstanceOf(Date);
      expect(locked.first?.now.getTime()).toBe(new Date(locked.dbNow ?? "").getTime());
      expect(await tx((trx) => store.lockConversationForTurn(trx, randomUUID()))).toBeUndefined();
    });
  });

  describe("listPendingInbound", () => {
    it("lists the pending chat rows in id order, and no claimed or pipeline row", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      await inbound(conv, "pipeline");
      const b = await inbound(conv);
      const c = await inbound(conv);
      await admit(conv, { inboundIds: [b] });

      expect(await tx((trx) => store.listPendingInbound(trx, conv.conversationId))).toEqual([
        { id: a, source: "scheduled" },
        { id: c, source: "scheduled" },
      ]);
    });
  });

  describe("hasWaitingInbound", () => {
    it("is true for a pending or claimed row and false once the rows are answered", async () => {
      const conv = await seedConversation(tx);
      expect(await tx((trx) => store.hasWaitingInbound(trx, conv.conversationId))).toBe(false);
      await inbound(conv, "pipeline");
      expect(await tx((trx) => store.hasWaitingInbound(trx, conv.conversationId))).toBe(false);
      const a = await inbound(conv);
      expect(await tx((trx) => store.hasWaitingInbound(trx, conv.conversationId))).toBe(true);
      const turn = await openWithUserRow(conv, [a]);
      expect(await tx((trx) => store.hasWaitingInbound(trx, conv.conversationId))).toBe(true);
      const reply = await message(conv, "assistant", a);
      await tx(async (trx) => store.completeTurn(trx, await lock(trx, conv), turn.id, reply));
      expect(await tx((trx) => store.hasWaitingInbound(trx, conv.conversationId))).toBe(false);
    });
  });

  describe("listNewestWaitingInbound", () => {
    const after = new Date("2026-12-08T11:00:00Z");
    const before = new Date("2026-12-08T12:00:00Z");
    const list = () => tx((trx) => store.listNewestWaitingInbound(trx, { after, before }));
    async function inboundAt(conv: Seeded, createdAt: Date, source?: "pipeline"): Promise<string> {
      const id = await inbound(conv, source);
      await db.update(inboundMessages).set({ createdAt }).where(eq(inboundMessages.id, id));
      return id;
    }

    it("lists each conversation's newest waiting row inside the bounds, every bound exclusive", async () => {
      const seeded = await seedConversation(tx);
      const conversation = async (): Promise<Seeded> => ({
        ...seeded,
        conversationId: (
          await tx((trx) =>
            new DrizzleConversationStore().createConversation(trx, {
              userId: seeded.userId,
              profileId: seeded.profileId,
              isPrivate: true,
            }),
          )
        ).id,
      });
      const [pending, claimed, atAfter, justAfter, atBefore, answered, stage] = [
        seeded,
        await conversation(),
        await conversation(),
        await conversation(),
        await conversation(),
        await conversation(),
        await conversation(),
      ];
      const inside = new Date("2026-12-08T11:30:00Z");
      await inboundAt(pending, inside);
      const newestPending = await inboundAt(pending, new Date("2026-12-08T11:40:00Z"));
      const claimedRow = await inboundAt(claimed, inside);
      await admit(claimed, { inboundIds: [claimedRow] });
      await inboundAt(atAfter, after);
      const justAfterRow = await inboundAt(justAfter, new Date(after.getTime() + 1));
      // At the upper bound: outside, so the older row is that conversation's newest.
      const olderThanBefore = await inboundAt(atBefore, inside);
      await inboundAt(atBefore, before);
      const answeredRow = await inboundAt(answered, inside);
      const turn = await openWithUserRow(answered, [answeredRow]);
      const reply = await message(answered, "assistant", answeredRow);
      await tx(async (trx) => store.completeTurn(trx, await lock(trx, answered), turn.id, reply));
      await inboundAt(stage, inside, "pipeline");

      expect(await list()).toEqual(
        [
          { conversationId: pending.conversationId, inboundMessageId: newestPending },
          { conversationId: claimed.conversationId, inboundMessageId: claimedRow },
          { conversationId: justAfter.conversationId, inboundMessageId: justAfterRow },
          { conversationId: atBefore.conversationId, inboundMessageId: olderThanBefore },
        ].sort((a, b) => a.inboundMessageId.localeCompare(b.inboundMessageId)),
      );
    });

    it("picks the newest row by its time, not its id", async () => {
      const conv = await seedConversation(tx);
      // A transaction that started inside the window and inserted first.
      const inside = await inboundAt(conv, new Date("2026-12-08T11:30:00Z"));
      // One that started before `after` and inserted second, so its id is higher.
      await inboundAt(conv, new Date("2026-12-08T10:00:00Z"));

      expect(await list()).toEqual([
        { conversationId: conv.conversationId, inboundMessageId: inside },
      ]);
    });

    it("leaves out a conversation whose newest waiting row is outside the bounds", async () => {
      const conv = await seedConversation(tx);
      await inboundAt(conv, new Date("2026-12-08T10:00:00Z"));
      await inboundAt(conv, new Date("2026-12-08T10:30:00Z"));

      expect(await list()).toEqual([]);
    });
  });

  describe("listInboundRows", () => {
    it("returns the rows that exist in id order, and throws for a pipeline row", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const stage = await inbound(conv, "pipeline");

      const rows = await tx((trx) => store.listInboundRows(trx, [b, a]));
      expect(rows.map((r) => [r.id, r.content, r.source])).toEqual([
        [a, "prompt scheduled", "scheduled"],
        [b, "prompt scheduled", "scheduled"],
      ]);
      // A deleted row (its channel removed) is left out.
      const rest = await tx((trx) => store.listInboundRows(trx, [a, randomUUID()]));
      expect(rest.map((r) => r.id)).toEqual([a]);
      await expect(tx((trx) => store.listInboundRows(trx, [stage]))).rejects.toThrow(/pipeline/);
    });
  });

  describe("admitTurn", () => {
    it("opens the turn and claims its rows", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const other = await inbound(conv);

      const turn = await admit(conv, {
        inboundIds: [b, a],
        deferredIds: [other],
        probedCooldownEpoch: "2026-06-01T09:00:00.000Z",
      });

      expect(turn).toMatchObject({
        status: "open",
        batchSource: "scheduled",
        inboundIds: [a, b],
        deferredIds: [other],
        settlementWake: "none",
        probedCooldownEpoch: "2026-06-01T09:00:00.000Z",
        userMessageId: null,
        pauses: 0,
      });
      expect(await batchStatuses([a, b, other])).toEqual([
        { status: "claimed", turnId: turn.id },
        { status: "claimed", turnId: turn.id },
        { status: "pending", turnId: null },
      ]);
      expect(await tx((trx) => store.findHeldTurn(trx, conv.conversationId))).toEqual(turn);
      expect(await tx((trx) => store.findTurnByExecutionKey(trx, turn.executionKey))).toEqual(turn);
    });

    it("throws, writing nothing, when a named row is not pending", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      await db
        .update(inboundMessages)
        .set({ batchStatus: "legacy" })
        .where(eq(inboundMessages.id, b));

      await expect(admit(conv, { inboundIds: [a, b] })).rejects.toThrow(
        /wrote 1 inbound rows of 2/,
      );
      expect(await tx((trx) => store.findHeldTurn(trx, conv.conversationId))).toBeUndefined();
      expect(await batchStatuses([a])).toEqual([{ status: "pending", turnId: null }]);
    });

    it("throws, writing nothing, when a named row is not of the batch's source", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      await expect(admit(conv, { inboundIds: [a], batchSource: "user" })).rejects.toThrow(
        /wrote 0 inbound rows of 1/,
      );
      expect(await batchStatuses([a])).toEqual([{ status: "pending", turnId: null }]);
    });

    it("throws on a transition of another conversation's turn", async () => {
      const conv = await seedConversation(tx);
      const other = {
        ...conv,
        conversationId: (
          await tx((trx) =>
            new DrizzleConversationStore().createConversation(trx, {
              userId: conv.userId,
              profileId: conv.profileId,
              isPrivate: true,
            }),
          )
        ).id,
      };
      const turn = await admit(conv, { inboundIds: [await inbound(conv)] });

      await expect(
        tx(async (trx) => store.deferToTurn(trx, await lock(trx, other), turn.id, [])),
      ).rejects.toThrow(/locked/);
      await expect(
        tx(async (trx) =>
          store.failTurn(trx, await lock(trx, other), turn.executionKey, "internal"),
        ),
      ).rejects.toThrow(/locked/);
    });

    // The conversation write keeps this unreachable; the index holds it regardless.
    it("refuses a second open turn on the conversation", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      await admit(conv, { inboundIds: [a] });

      const error = await admit(conv, { inboundIds: [b] }).then(
        () => null,
        (e: unknown) => e,
      );
      const pg = findPgErrorByCode(error, ["23505"]);
      expect(pg === null ? error : constraintNameOf(pg)).toBe("uq_turns_open");
    });
  });

  describe("deferToTurn", () => {
    it("appends the ids an open turn doesn't hold, and is stale on a settled turn", async () => {
      const conv = await seedConversation(tx);
      const [a, b, c] = [await inbound(conv), await inbound(conv), await inbound(conv)];
      const turn = await openWithUserRow(conv, [a]);

      const first = await tx(async (trx) =>
        store.deferToTurn(trx, await lock(trx, conv), turn.id, [b]),
      );
      assertKind(first, "transitioned");
      expect(first.turn.deferredIds).toEqual([b]);
      const second = await tx(async (trx) =>
        store.deferToTurn(trx, await lock(trx, conv), turn.id, [b, c]),
      );
      assertKind(second, "transitioned");
      expect(second.turn.deferredIds).toEqual([b, c]);

      const reply = await message(conv, "assistant", a);
      await tx(async (trx) => store.completeTurn(trx, await lock(trx, conv), turn.id, reply));
      const late = await tx(async (trx) =>
        store.deferToTurn(trx, await lock(trx, conv), turn.id, [c]),
      );
      assertKind(late, "stale");
      expect(late.turn.status).toBe("completed");
      expect(
        await tx(async (trx) => store.deferToTurn(trx, await lock(trx, conv), randomUUID(), [c])),
      ).toEqual({
        kind: "not_found",
      });
    });
  });

  describe("deferToTurn on a paused turn", () => {
    it("appends the ids and keeps the turn paused", async () => {
      const conv = await seedConversation(tx);
      const [a, b] = [await inbound(conv), await inbound(conv)];
      const turn = await admit(conv, { inboundIds: [a] });
      assertKind(await pause(conv, turn.id, 1), "paused");

      const deferred = await tx(async (trx) =>
        store.deferToTurn(trx, await lock(trx, conv), turn.id, [b]),
      );

      assertKind(deferred, "transitioned");
      expect(deferred.turn).toMatchObject({
        status: "paused",
        pauseReason: "provider_unavailable",
        pauses: 1,
        deferredIds: [b],
      });
    });
  });

  describe("pauseTurn", () => {
    it("pauses an open turn at the next generation, which the held read returns, and a replay returns it paused", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a] });

      const paused = await pause(conv, turn.id, 1, "auth");

      assertKind(paused, "paused");
      expect(paused.turn).toEqual({ ...turn, status: "paused", pauseReason: "auth", pauses: 1 });
      expect(await tx((trx) => store.findHeldTurn(trx, conv.conversationId))).toEqual(paused.turn);
      expect(await pause(conv, turn.id, 1, "auth")).toEqual(paused);
      expect(await batchStatuses([a])).toEqual([{ status: "claimed", turnId: turn.id }]);
    });

    it("is stale at a generation the turn is not one pause short of, and on a settled turn", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a] });

      const skipped = await pause(conv, turn.id, 2);
      assertKind(skipped, "stale");
      expect(skipped.turn).toMatchObject({ status: "open", pauses: 0 });

      assertKind(await pause(conv, turn.id, 1), "paused");
      const again = await pause(conv, turn.id, 2);
      assertKind(again, "stale");
      expect(again.turn).toMatchObject({ status: "paused", pauses: 1 });

      await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, "internal"),
      );
      const failed = await pause(conv, turn.id, 2);
      assertKind(failed, "stale");
      expect(failed.turn.status).toBe("failed");
      expect(await pause(conv, randomUUID(), 1)).toEqual({ kind: "not_found" });
    });
  });

  describe("resumeTurn", () => {
    it("opens a paused turn, clearing its reason, and a replay returns resumed", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a] });
      assertKind(await pause(conv, turn.id, 1), "paused");

      const resumed = await resume(conv, turn.id, 1);

      assertKind(resumed, "resumed");
      expect(resumed.turn).toEqual({ ...turn, pauses: 1 });
      expect(await pauseReasonOf(turn.id)).toBeNull();
      expect(await resume(conv, turn.id, 1)).toEqual(resumed);
      // The next pause is the next generation.
      const next = await pause(conv, turn.id, 2, "billing");
      assertKind(next, "paused");
      expect(next.turn).toMatchObject({ pauses: 2, pauseReason: "billing" });
    });

    it("is stale for another generation, on a turn never paused at it, and on a settled turn", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a] });

      const never = await resume(conv, turn.id, 1);
      assertKind(never, "stale");
      expect(never.turn).toMatchObject({ status: "open", pauses: 0 });

      assertKind(await pause(conv, turn.id, 1), "paused");
      const other = await resume(conv, turn.id, 2);
      assertKind(other, "stale");
      expect(other.turn).toMatchObject({ status: "paused", pauses: 1 });

      await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, "internal"),
      );
      const failed = await resume(conv, turn.id, 1);
      assertKind(failed, "stale");
      expect(failed.turn.status).toBe("failed");
      expect(await resume(conv, randomUUID(), 1)).toEqual({ kind: "not_found" });
    });
  });

  describe("listTurnRequests", () => {
    it("lists what the conversation's turns answer, once each has its user row", async () => {
      const conv = await seedConversation(tx);
      const { id: other } = await tx((trx) =>
        new DrizzleConversationStore().createConversation(trx, { ...conv, isPrivate: true }),
      );
      const [a, b] = [await inbound(conv), await inbound(conv)];
      const list = () => tx((trx) => store.listTurnRequests(trx, conv.conversationId));
      const elsewhere = { ...conv, conversationId: other };
      await openWithUserRow(elsewhere, [await inbound(elsewhere)]);

      const turn = await admit(conv, { inboundIds: [a, b] });
      expect(await list()).toEqual([]);

      const row = await message(conv, "user", b);
      await tx((trx) => store.setTurnUserMessage(trx, turn.id, 0, row));
      expect(await list()).toEqual([
        { executionKey: turn.executionKey, userMessageId: row, inboundIds: [a, b], held: true },
      ]);

      await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, "internal"),
      );
      expect(await list()).toMatchObject([{ held: false }]);
    });
  });

  describe("setTurnUserMessage", () => {
    it("sets the user row once", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a] });
      const row = await message(conv, "user", a);

      const first = await tx((trx) => store.setTurnUserMessage(trx, turn.id, 0, row));
      assertKind(first, "transitioned");
      expect(first.turn.userMessageId).toBe(row);
      const again = await tx((trx) => store.setTurnUserMessage(trx, turn.id, 0, row));
      assertKind(again, "stale");
      expect(again.turn.userMessageId).toBe(row);
    });

    it("sets nothing for a generation the turn has resumed past, then sets it at the turn's", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a] });
      const row = await message(conv, "user", a);
      await pause(conv, turn.id, 1);
      await resume(conv, turn.id, 1);

      const late = await tx((trx) => store.setTurnUserMessage(trx, turn.id, 0, row));
      assertKind(late, "stale");
      expect(late.turn.userMessageId).toBeNull();
      const current = await tx((trx) => store.setTurnUserMessage(trx, turn.id, 1, row));
      assertKind(current, "transitioned");
    });
  });

  describe("completeTurn", () => {
    it("answers the rows and owes no wake when nothing was deferred", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await openWithUserRow(conv, [a]);
      const reply = await message(conv, "assistant", a);

      const done = await tx(async (trx) =>
        store.completeTurn(trx, await lock(trx, conv), turn.id, reply),
      );

      assertKind(done, "transitioned");
      expect(done.turn).toMatchObject({
        status: "completed",
        replyMessageId: reply,
        settlementWake: "none",
      });
      expect(await batchStatuses([a])).toEqual([{ status: "answered", turnId: turn.id }]);
      expect(await tx((trx) => store.findHeldTurn(trx, conv.conversationId))).toBeUndefined();
    });

    it("owes the settlement wake when rows were deferred, and is stale on a second complete", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const turn = await openWithUserRow(conv, [a]);
      await tx(async (trx) => store.deferToTurn(trx, await lock(trx, conv), turn.id, [b]));
      const reply = await message(conv, "assistant", a);

      const done = await tx(async (trx) =>
        store.completeTurn(trx, await lock(trx, conv), turn.id, reply),
      );
      assertKind(done, "transitioned");
      expect(done.turn.settlementWake).toBe("owed");
      expect(await batchStatuses([b])).toEqual([{ status: "pending", turnId: null }]);

      const again = await tx(async (trx) =>
        store.completeTurn(trx, await lock(trx, conv), turn.id, reply),
      );
      assertKind(again, "stale");
      expect(again.turn.status).toBe("completed");
      expect(
        await tx(async (trx) =>
          store.completeTurn(trx, await lock(trx, conv), randomUUID(), reply),
        ),
      ).toEqual({
        kind: "not_found",
      });
    });

    it("answers the rows that are left when one was deleted", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const turn = await openWithUserRow(conv, [a, b]);
      // Removing a channel deletes its inbound rows whatever their batch status.
      await db.delete(inboundMessages).where(eq(inboundMessages.id, a));
      const reply = await message(conv, "assistant", b);

      const done = await tx(async (trx) =>
        store.completeTurn(trx, await lock(trx, conv), turn.id, reply),
      );

      assertKind(done, "transitioned");
      expect(done.turn.status).toBe("completed");
      expect(await batchStatuses([a, b])).toEqual([
        undefined,
        { status: "answered", turnId: turn.id },
      ]);
    });

    it("throws when a row left its claim", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await openWithUserRow(conv, [a]);
      // Bypass the store: the state only a bug could leave.
      await db.execute(sql`UPDATE inbound_messages SET batch_status = 'answered' WHERE id = ${a}`);
      const reply = await message(conv, "assistant", a);

      await expect(
        tx(async (trx) => store.completeTurn(trx, await lock(trx, conv), turn.id, reply)),
      ).rejects.toThrow(/wrote 0 inbound rows of 1/);
    });
  });

  describe("failTurn", () => {
    it("internal: releases the rows and owes no wake", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a, b] });

      const failed = await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, "internal"),
      );

      assertKind(failed, "transitioned");
      expect(failed.turn).toMatchObject({
        status: "failed",
        failureKind: "internal",
        settlementWake: "none",
      });
      expect(await batchStatuses([a, b])).toEqual([
        { status: "pending", turnId: null },
        { status: "pending", turnId: null },
      ]);
      // A second report reads stale.
      const again = await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, "internal"),
      );
      assertKind(again, "stale");
      expect(again.turn.status).toBe("failed");
    });

    it.each([
      "bad_request",
      "auth",
      "billing",
      "provider_unavailable",
      "timed_out",
      "cancelled",
      "terminated",
      "operator",
    ] as const)("%s: releases the rows and owes no wake", async (failureKind) => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a] });

      const failed = await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, failureKind),
      );

      assertKind(failed, "transitioned");
      expect(failed.turn).toMatchObject({ status: "failed", failureKind, settlementWake: "none" });
      expect(await batchStatuses([a])).toEqual([{ status: "pending", turnId: null }]);
    });

    it("releases the rows that are left when one was deleted", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a, b] });
      await db.delete(inboundMessages).where(eq(inboundMessages.id, a));

      const failed = await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, "internal"),
      );

      assertKind(failed, "transitioned");
      expect(await batchStatuses([a, b])).toEqual([undefined, { status: "pending", turnId: null }]);
    });

    it("throws when a row left its claim", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a] });
      // Bypass the store: the state only a bug could leave.
      await db.execute(sql`UPDATE inbound_messages SET batch_status = 'answered' WHERE id = ${a}`);

      await expect(
        tx(async (trx) =>
          store.failTurn(trx, await lock(trx, conv), turn.executionKey, "internal"),
        ),
      ).rejects.toThrow(/wrote 0 inbound rows of 1/);
    });

    it("abandoned: releases the rows and owes the wake", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a] });

      const failed = await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, "abandoned"),
      );

      assertKind(failed, "transitioned");
      expect(failed.turn).toMatchObject({ failureKind: "abandoned", settlementWake: "owed" });
      expect(await batchStatuses([a])).toEqual([{ status: "pending", turnId: null }]);
    });

    it.each([
      "internal",
      "rows_deleted",
      "bad_request",
      "provider_unavailable",
      "cancelled",
      "abandoned",
    ] as const)("%s: owes the settlement wake for the rows deferred to it", async (failureKind) => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const deferred = await inbound(conv);
      const turn = await admit(conv, { inboundIds: [a], deferredIds: [deferred] });

      const failed = await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, failureKind),
      );

      assertKind(failed, "transitioned");
      expect(failed.turn).toMatchObject({ status: "failed", failureKind, settlementWake: "owed" });
      expect(await batchStatuses([a, deferred])).toEqual([
        { status: "pending", turnId: null },
        { status: "pending", turnId: null },
      ]);
    });

    it("is stale on a completed turn and not_found for an unknown key", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const turn = await openWithUserRow(conv, [a]);
      const reply = await message(conv, "assistant", a);
      await tx(async (trx) => store.completeTurn(trx, await lock(trx, conv), turn.id, reply));

      const late = await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, "internal"),
      );
      assertKind(late, "stale");
      expect(late.turn.status).toBe("completed");
      expect(await batchStatuses([a])).toEqual([{ status: "answered", turnId: turn.id }]);
      expect(
        await tx(async (trx) =>
          store.failTurn(trx, await lock(trx, conv), "inngest:unknown", "internal"),
        ),
      ).toEqual({
        kind: "not_found",
      });
    });
  });

  describe("failTurn of a paused turn", () => {
    it("fails it, clearing its reason, releasing its rows and owing the wake its deferred rows owe", async () => {
      const conv = await seedConversation(tx);
      const [a, b] = [await inbound(conv), await inbound(conv)];
      const turn = await admit(conv, { inboundIds: [a], deferredIds: [b] });
      assertKind(await pause(conv, turn.id, 1), "paused");

      const failed = await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), turn.executionKey, "provider_unavailable"),
      );

      assertKind(failed, "transitioned");
      expect(failed.turn).toMatchObject({
        status: "failed",
        failureKind: "provider_unavailable",
        pauses: 1,
        settlementWake: "owed",
      });
      expect(await pauseReasonOf(turn.id)).toBeNull();
      expect(await batchStatuses([a])).toEqual([{ status: "pending", turnId: null }]);
      expect(await tx((trx) => store.findHeldTurn(trx, conv.conversationId))).toBeUndefined();
    });
  });

  describe("a pipeline turn", () => {
    const EXEMPT = { status: "exempt", turnId: null };

    /** A chat row deferred to the held turn. */
    async function deferOne(conv: Seeded, turnId: string): Promise<string> {
      const row = await inbound(conv);
      await tx(async (trx) => store.deferToTurn(trx, await lock(trx, conv), turnId, [row]));
      return row;
    }

    it.each([
      { name: "no rows", deferring: false, settlementWake: "none" },
      { name: "rows", deferring: true, settlementWake: "owed" },
    ] as const)(
      "completes with $name deferred to it, leaving its own row exempt",
      async ({ deferring, settlementWake }) => {
        const conv = await seedConversation(tx);
        const turn = await openPipelineTurn(db, tx, conv.conversationId);
        const deferred = deferring ? [await deferOne(conv, turn.id)] : [];
        const cursor = expectDefined(turn.inboundIds[0], "the prompt row");
        const userRow = await message(conv, "user", cursor);
        await tx((trx) => store.setTurnUserMessage(trx, turn.id, 0, userRow));
        const reply = await message(conv, "assistant", cursor);

        const completed = await tx(async (trx) =>
          store.completeTurn(trx, await lock(trx, conv), turn.id, reply),
        );

        assertKind(completed, "transitioned");
        expect(completed.turn).toMatchObject({ status: "completed", settlementWake });
        expect(await batchStatuses([cursor, ...deferred])).toEqual([
          EXEMPT,
          ...deferred.map(() => ({ status: "pending", turnId: null })),
        ]);
      },
    );

    it.each([
      { failureKind: "internal", deferring: false, settlementWake: "none" },
      { failureKind: "internal", deferring: true, settlementWake: "owed" },
      { failureKind: "abandoned", deferring: false, settlementWake: "owed" },
      { failureKind: "abandoned", deferring: true, settlementWake: "owed" },
    ] as const)(
      "fails $failureKind, rows deferred: $deferring, leaving its own row exempt",
      async ({ failureKind, deferring, settlementWake }) => {
        const conv = await seedConversation(tx);
        const turn = await openPipelineTurn(db, tx, conv.conversationId);
        const deferred = deferring ? [await deferOne(conv, turn.id)] : [];
        await pause(conv, turn.id, 1);

        const failed = await tx(async (trx) =>
          store.failTurn(trx, await lock(trx, conv), turn.executionKey, failureKind),
        );

        assertKind(failed, "transitioned");
        expect(failed.turn).toMatchObject({ status: "failed", failureKind, settlementWake });
        expect(await batchStatuses([...turn.inboundIds, ...deferred])).toEqual([
          EXEMPT,
          ...deferred.map(() => ({ status: "pending", turnId: null })),
        ]);
      },
    );

    it("is asked for no interrupt", async () => {
      const conv = await seedConversation(tx);
      const turn = await openPipelineTurn(db, tx, conv.conversationId);

      const refused = await tx(async (trx) =>
        store.requestInterrupt(trx, await lock(trx, conv), turn.id, "inbound-ready-1"),
      );

      assertKind(refused, "stale");
      expect(refused.turn.interruptWakeId).toBeNull();
    });
  });

  describe("consumeSettlementWake", () => {
    it("moves owed to consumed once, and is stale on a turn that owes none", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const owing = await admit(conv, { inboundIds: [a] });
      await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), owing.executionKey, "abandoned"),
      );

      const consumed = await tx(async (trx) =>
        store.consumeSettlementWake(trx, await lock(trx, conv), owing.id),
      );
      assertKind(consumed, "transitioned");
      expect(consumed.turn).toMatchObject({ status: "failed", settlementWake: "consumed" });
      const again = await tx(async (trx) =>
        store.consumeSettlementWake(trx, await lock(trx, conv), owing.id),
      );
      assertKind(again, "stale");
      expect(again.turn.settlementWake).toBe("consumed");

      const plain = await admit(conv, { inboundIds: [b] });
      const none = await tx(async (trx) =>
        store.consumeSettlementWake(trx, await lock(trx, conv), plain.id),
      );
      assertKind(none, "stale");
      expect(none.turn.settlementWake).toBe("none");
      expect(
        await tx(async (trx) =>
          store.consumeSettlementWake(trx, await lock(trx, conv), randomUUID()),
        ),
      ).toEqual({
        kind: "not_found",
      });
    });
  });

  describe("consumeSettlementWake of a re-driven wake", () => {
    it("moves redriven to consumed once", async () => {
      const conv = await seedConversation(tx);
      const owing = await admit(conv, { inboundIds: [await inbound(conv)] });
      await tx(async (trx) =>
        store.failTurn(trx, await lock(trx, conv), owing.executionKey, "abandoned"),
      );
      // The reconciler's re-drive, written past the store.
      await db.execute(sql`UPDATE turns SET settlement_wake = 'redriven' WHERE id = ${owing.id}`);

      const consumed = await tx(async (trx) =>
        store.consumeSettlementWake(trx, await lock(trx, conv), owing.id),
      );

      assertKind(consumed, "transitioned");
      expect(consumed.turn.settlementWake).toBe("consumed");
      const again = await tx(async (trx) =>
        store.consumeSettlementWake(trx, await lock(trx, conv), owing.id),
      );
      assertKind(again, "stale");
    });
  });

  describe("boundExitWrite", () => {
    it("sets lock_timeout and statement_timeout for its transaction only", async () => {
      const settings = (trx: Transaction) =>
        trx.execute(
          sql`SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement`,
        );
      const SettingsSchema = z.object({
        rows: z.array(z.object({ lock: z.string(), statement: z.string() })),
      });

      const inside = await tx(async (trx) => {
        await store.boundExitWrite(trx);
        return SettingsSchema.parse(await settings(trx)).rows[0];
      });
      const after = await tx(async (trx) => SettingsSchema.parse(await settings(trx)).rows[0]);

      expect(inside).toEqual({ lock: "2s", statement: "5s" });
      expect(after).toEqual({ lock: "0", statement: "0" });
    });
  });

  describe("clearCooldownEpoch", () => {
    it("clears its own epoch and keeps a newer one", async () => {
      const conv = await seedConversation(tx);
      const conversations = new DrizzleConversationStore();
      const epoch = (lastErroredAt: string) => ({
        lastErroredAt,
        cooldownSeconds: 60,
        consecutiveFailures: 1,
      });
      await tx((trx) =>
        conversations.writeCooldownState(
          trx,
          conv.conversationId,
          epoch("2026-06-01T09:05:00.000Z"),
        ),
      );

      expect(
        await tx(async (trx) =>
          store.clearCooldownEpoch(trx, await lock(trx, conv), "2026-06-01T09:00:00.000Z"),
        ),
      ).toBe(false);
      expect(
        (await tx((trx) => conversations.getConversation(trx, conv.conversationId)))?.cooldownState,
      ).toEqual(epoch("2026-06-01T09:05:00.000Z"));
      expect(
        await tx(async (trx) =>
          store.clearCooldownEpoch(trx, await lock(trx, conv), "2026-06-01T09:05:00.000Z"),
        ),
      ).toBe(true);
      expect(
        (await tx((trx) => conversations.getConversation(trx, conv.conversationId)))?.cooldownState,
      ).toBeNull();
    });
  });

  describe("the interrupt", () => {
    /** A held `user` turn over a fresh user row, and that row's id. */
    async function userTurn(conv: Seeded) {
      const a = await userInbound(conv);
      return { a, turn: await admit(conv, { inboundIds: [a], batchSource: "user" }) };
    }

    async function request(conv: Seeded, turnId: string, wake: string) {
      return tx(async (trx) => store.requestInterrupt(trx, await lock(trx, conv), turnId, wake));
    }

    async function userRow(conv: Seeded, turnId: string, cursor: string) {
      const row = await message(conv, "user", cursor);
      await tx((trx) => store.setTurnUserMessage(trx, turnId, 0, row));
    }

    it("requestInterrupt writes the wake once on a held user turn, the status untouched", async () => {
      const conv = await seedConversation(tx);
      const { turn } = await userTurn(conv);

      const first = await request(conv, turn.id, "inbound-ready-1");
      assertKind(first, "transitioned");
      expect(first.turn).toMatchObject({ status: "open", interruptWakeId: "inbound-ready-1" });

      const second = await request(conv, turn.id, "inbound-ready-2");
      assertKind(second, "stale");
      expect(second.turn.interruptWakeId).toBe("inbound-ready-1");
      expect(await request(conv, randomUUID(), "inbound-ready-3")).toEqual({ kind: "not_found" });
    });

    it("resumeTurn refuses a paused turn carrying a request, writing nothing", async () => {
      const conv = await seedConversation(tx);
      const { turn } = await userTurn(conv);
      assertKind(await pause(conv, turn.id, 1), "paused");
      assertKind(await request(conv, turn.id, "inbound-ready-1"), "transitioned");

      const refused = await resume(conv, turn.id, 1);

      assertKind(refused, "interrupt_requested");
      expect(refused.turn).toMatchObject({ status: "paused", pauses: 1 });
      expect(await pauseReasonOf(turn.id)).toBe("provider_unavailable");
    });

    it("resumeTurn's replay of a resume committed before the request returns resumed", async () => {
      const conv = await seedConversation(tx);
      const { turn } = await userTurn(conv);
      assertKind(await pause(conv, turn.id, 1), "paused");
      assertKind(await resume(conv, turn.id, 1), "resumed");
      assertKind(await request(conv, turn.id, "inbound-ready-1"), "transitioned");

      assertKind(await resume(conv, turn.id, 1), "resumed");
    });

    it("requestInterrupt writes the wake on a paused user turn", async () => {
      const conv = await seedConversation(tx);
      const { turn } = await userTurn(conv);
      assertKind(await pause(conv, turn.id, 1), "paused");

      const requested = await request(conv, turn.id, "inbound-ready-1");

      assertKind(requested, "transitioned");
      expect(requested.turn).toMatchObject({
        status: "paused",
        interruptWakeId: "inbound-ready-1",
      });
    });

    it("requestInterrupt is stale on a held scheduled turn and on a completed one", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const scheduled = await openWithUserRow(conv, [a]);

      const refused = await request(conv, scheduled.id, "inbound-ready-1");
      assertKind(refused, "stale");
      expect(refused.turn.interruptWakeId).toBeNull();

      const reply = await message(conv, "assistant", a);
      await tx(async (trx) => store.completeTurn(trx, await lock(trx, conv), scheduled.id, reply));
      const late = await tx(async (trx) =>
        store.requestInterrupt(trx, await lock(trx, conv), scheduled.id, "inbound-ready-2"),
      );
      assertKind(late, "stale");
      expect(late.turn.status).toBe("completed");
    });

    it("findTurnByInterruptWake reads the turn its request named", async () => {
      const conv = await seedConversation(tx);
      const { turn } = await userTurn(conv);
      await request(conv, turn.id, "inbound-ready-1");

      const found = await tx((trx) => store.findTurnByInterruptWake(trx, "inbound-ready-1"));
      expect(found?.id).toBe(turn.id);
      expect(
        await tx((trx) => store.findTurnByInterruptWake(trx, "inbound-ready-2")),
      ).toBeUndefined();
    });

    it("lockTurnForExit reads the turn, and throws for another conversation's", async () => {
      const conv = await seedConversation(tx);
      const { turn } = await userTurn(conv);
      const other = await tx((trx) =>
        new DrizzleConversationStore().createConversation(trx, {
          userId: conv.userId,
          profileId: conv.profileId,
          isPrivate: true,
        }),
      );

      const found = await tx(async (trx) =>
        store.lockTurnForExit(trx, await lock(trx, conv), turn.id),
      );
      expect(found?.id).toBe(turn.id);
      expect(
        await tx(async (trx) => store.lockTurnForExit(trx, await lock(trx, conv), randomUUID())),
      ).toBeUndefined();
      await expect(
        tx(async (trx) =>
          store.lockTurnForExit(
            trx,
            await lock(trx, { ...conv, conversationId: other.id }),
            turn.id,
          ),
        ),
      ).rejects.toThrow();
    });

    it("interruptTurn answers the rows of a requested turn with its user row, and owes the wake its deferred rows owe", async () => {
      const conv = await seedConversation(tx);
      const { a, turn } = await userTurn(conv);
      const b = await userInbound(conv);
      await tx(async (trx) => store.deferToTurn(trx, await lock(trx, conv), turn.id, [b]));
      await userRow(conv, turn.id, a);
      await request(conv, turn.id, "inbound-ready-1");
      const reply = await message(conv, "assistant", a);

      const done = await tx(async (trx) =>
        store.interruptTurn(trx, await lock(trx, conv), turn.id, reply),
      );

      assertKind(done, "transitioned");
      expect(done.turn).toMatchObject({
        status: "interrupted",
        replyMessageId: reply,
        interruptWakeId: "inbound-ready-1",
        settlementWake: "owed",
      });
      expect(await batchStatuses([a, b])).toEqual([
        { status: "answered", turnId: turn.id },
        { status: "pending", turnId: null },
      ]);
      expect(await tx((trx) => store.findHeldTurn(trx, conv.conversationId))).toBeUndefined();
      const again = await tx(async (trx) =>
        store.interruptTurn(trx, await lock(trx, conv), turn.id, reply),
      );
      assertKind(again, "stale");
      expect(again.turn.status).toBe("interrupted");
    });

    it("interruptTurn clears a paused turn's reason and owes no wake with nothing deferred", async () => {
      const conv = await seedConversation(tx);
      const { a, turn } = await userTurn(conv);
      await userRow(conv, turn.id, a);
      assertKind(await pause(conv, turn.id, 1), "paused");
      await request(conv, turn.id, "inbound-ready-1");
      const reply = await message(conv, "assistant", a);

      const done = await tx(async (trx) =>
        store.interruptTurn(trx, await lock(trx, conv), turn.id, reply),
      );

      assertKind(done, "transitioned");
      expect(done.turn).toMatchObject({ status: "interrupted", settlementWake: "none" });
      expect(await pauseReasonOf(turn.id)).toBeNull();
    });

    it("interruptTurn is stale on a turn with no request and on one with no user row", async () => {
      const conv = await seedConversation(tx);
      const { a, turn } = await userTurn(conv);
      const reply = await message(conv, "assistant", a);
      const interrupt = () =>
        tx(async (trx) => store.interruptTurn(trx, await lock(trx, conv), turn.id, reply));

      await userRow(conv, turn.id, a);
      assertKind(await interrupt(), "stale");

      const other = {
        ...conv,
        conversationId: (
          await tx((trx) =>
            new DrizzleConversationStore().createConversation(trx, {
              userId: conv.userId,
              profileId: conv.profileId,
              isPrivate: true,
            }),
          )
        ).id,
      };
      const unwritten = await userTurn(other);
      await request(other, unwritten.turn.id, "inbound-ready-1");
      const early = await tx(async (trx) =>
        store.interruptTurn(trx, await lock(trx, other), unwritten.turn.id, reply),
      );
      assertKind(early, "stale");
      expect(early.turn.status).toBe("open");
      expect(await batchStatuses([a])).toEqual([{ status: "claimed", turnId: turn.id }]);
    });

    it("releaseTurn fails a requested turn with no user row, releasing its rows and owing the wake", async () => {
      const conv = await seedConversation(tx);
      const { a, turn } = await userTurn(conv);
      await request(conv, turn.id, "inbound-ready-1");

      const released = await tx(async (trx) =>
        store.releaseTurn(trx, await lock(trx, conv), turn.id),
      );

      assertKind(released, "transitioned");
      expect(released.turn).toMatchObject({
        status: "failed",
        failureKind: "released",
        settlementWake: "owed",
      });
      expect(await batchStatuses([a])).toEqual([{ status: "pending", turnId: null }]);
      assertKind(
        await tx(async (trx) => store.releaseTurn(trx, await lock(trx, conv), turn.id)),
        "stale",
      );
    });

    it("releaseTurn is stale on a turn with its user row and on one with no request", async () => {
      const conv = await seedConversation(tx);
      const { a, turn } = await userTurn(conv);
      const release = () =>
        tx(async (trx) => store.releaseTurn(trx, await lock(trx, conv), turn.id));

      assertKind(await release(), "stale");
      await userRow(conv, turn.id, a);
      await request(conv, turn.id, "inbound-ready-1");
      const late = await release();
      assertKind(late, "stale");
      expect(late.turn.status).toBe("open");
      expect(await batchStatuses([a])).toEqual([{ status: "claimed", turnId: turn.id }]);
    });
  });

  describe("CHECKs", () => {
    /** Insert a turn row past the store, its columns as SQL literals over an open, owing-nothing default. */
    async function turnRow(conv: Seeded, inboundId: string, columns: Record<string, string>) {
      const row: Record<string, string> = {
        execution_key: `'k-${randomUUID()}'`,
        conversation_id: `'${conv.conversationId}'`,
        status: "'open'",
        batch_source: "'scheduled'",
        inbound_ids: `ARRAY['${inboundId}']::uuid[]`,
        deferred_ids: "'{}'::uuid[]",
        settlement_wake: "'none'",
        pauses: "0",
        ...columns,
      };
      return failure(
        sql.raw(
          `INSERT INTO turns (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).join(", ")})`,
        ),
      );
    }

    it("refuse a settlement wake an open turn, a plain complete or an internal fail would owe", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const user = `'${await message(conv, "user", a)}'`;
      const reply = `'${await message(conv, "assistant", a)}'`;
      const wake = { code: "23514", constraint: "chk_turns_settlement_wake" };

      expect(await turnRow(conv, a, { settlement_wake: "'owed'" })).toEqual(wake);
      expect(
        await turnRow(conv, a, {
          status: "'completed'",
          settlement_wake: "'owed'",
          user_message_id: user,
          reply_message_id: reply,
        }),
      ).toEqual(wake);
      expect(
        await turnRow(conv, a, {
          status: "'failed'",
          settlement_wake: "'owed'",
          failure_kind: "'internal'",
        }),
      ).toEqual(wake);
      expect(await turnRow(conv, a, { status: "'failed'", failure_kind: "'abandoned'" })).toEqual(
        wake,
      );
      expect(
        await turnRow(conv, a, {
          status: "'failed'",
          settlement_wake: "'consumed'",
          failure_kind: "'abandoned'",
        }),
      ).toBeNull();
    });

    it("hold an operator's turn to the wake its deferred rows owe, none for its own rows, and its kind to failed", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const operator = { status: "'failed'", failure_kind: "'operator'" };
      const wake = { code: "23514", constraint: "chk_turns_settlement_wake" };

      expect(await turnRow(conv, a, operator)).toBeNull();
      expect(await turnRow(conv, a, { ...operator, settlement_wake: "'owed'" })).toEqual(wake);
      expect(
        await turnRow(conv, a, {
          ...operator,
          deferred_ids: `ARRAY['${b}']::uuid[]`,
          settlement_wake: "'owed'",
        }),
      ).toBeNull();
      expect(await turnRow(conv, a, { failure_kind: "'operator'" })).toEqual({
        code: "23514",
        constraint: "chk_turns_failure_kind",
      });
    });

    it("hold every exit to the wake its deferred rows owe, and a turn with none to none", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const b = await inbound(conv);
      const deferred = `ARRAY['${b}']::uuid[]`;
      const user = `'${await message(conv, "user", a)}'`;
      const reply = `'${await message(conv, "assistant", a)}'`;
      const completed = { status: "'completed'", user_message_id: user, reply_message_id: reply };
      const wake = { code: "23514", constraint: "chk_turns_settlement_wake" };

      expect(
        await turnRow(conv, a, {
          status: "'failed'",
          failure_kind: "'internal'",
          deferred_ids: deferred,
        }),
      ).toEqual(wake);
      expect(
        await turnRow(conv, a, {
          status: "'failed'",
          failure_kind: "'rows_deleted'",
          deferred_ids: deferred,
          settlement_wake: "'owed'",
        }),
      ).toBeNull();
      expect(
        await turnRow(conv, a, {
          status: "'failed'",
          failure_kind: "'internal'",
          deferred_ids: deferred,
          settlement_wake: "'owed'",
        }),
      ).toBeNull();
      expect(await turnRow(conv, a, { ...completed, deferred_ids: deferred })).toEqual(wake);
      // `failure_kind` is NULL on a completed turn: the CHECK still reads false, not NULL.
      expect(await turnRow(conv, a, { ...completed, settlement_wake: "'owed'" })).toEqual(wake);
      expect(await turnRow(conv, a, { ...completed, settlement_wake: "'redriven'" })).toEqual(wake);
      expect(await turnRow(conv, a, { deferred_ids: deferred, settlement_wake: "'owed'" })).toEqual(
        wake,
      );
      expect(
        await turnRow(conv, a, {
          status: "'failed'",
          failure_kind: "'abandoned'",
          settlement_wake: "'redriven'",
        }),
      ).toBeNull();
    });

    it("refuse per-state fields outside their states, and an empty batch", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const user = `'${await message(conv, "user", a)}'`;
      const reply = `'${await message(conv, "assistant", a)}'`;

      expect(await turnRow(conv, a, { status: "'completed'", user_message_id: user })).toEqual({
        code: "23514",
        constraint: "chk_turns_reply",
      });
      expect(await turnRow(conv, a, { status: "'completed'", reply_message_id: reply })).toEqual({
        code: "23514",
        constraint: "chk_turns_user_message",
      });
      expect(await turnRow(conv, a, { failure_kind: "'internal'" })).toEqual({
        code: "23514",
        constraint: "chk_turns_failure_kind",
      });
      expect(await turnRow(conv, a, { inbound_ids: "'{}'::uuid[]" })).toEqual({
        code: "23514",
        constraint: "chk_turns_inbound_ids",
      });
      expect(await turnRow(conv, a, { pauses: "-1" })).toEqual({
        code: "23514",
        constraint: "chk_turns_pauses",
      });
      expect(await turnRow(conv, a, { pauses: "3" })).toBeNull();
    });

    it("tie the pause reason to the paused state", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);

      expect(await turnRow(conv, a, { status: "'paused'", pauses: "1" })).toEqual({
        code: "23514",
        constraint: "chk_turns_pause_reason",
      });
      expect(await turnRow(conv, a, { pause_reason: "'auth'" })).toEqual({
        code: "23514",
        constraint: "chk_turns_pause_reason",
      });
      expect(
        await turnRow(conv, a, {
          status: "'failed'",
          failure_kind: "'auth'",
          pause_reason: "'auth'",
        }),
      ).toEqual({ code: "23514", constraint: "chk_turns_pause_reason" });
      expect(
        await turnRow(conv, a, { status: "'paused'", pauses: "1", pause_reason: "'timed_out'" }),
      ).toBeNull();
    });

    it("hold an interrupted turn to its request, its user row and its reply", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const user = `'${await message(conv, "user", a)}'`;
      const reply = `'${await message(conv, "assistant", a)}'`;
      const interrupted = {
        status: "'interrupted'",
        batch_source: "'user'",
        interrupt_wake_id: `'wake-${randomUUID()}'`,
        user_message_id: user,
        reply_message_id: reply,
      };

      expect(await turnRow(conv, a, interrupted)).toBeNull();
      expect(await turnRow(conv, a, { ...interrupted, interrupt_wake_id: "NULL" })).toEqual({
        code: "23514",
        constraint: "chk_turns_interrupted",
      });
      expect(await turnRow(conv, a, { ...interrupted, reply_message_id: "NULL" })).toEqual({
        code: "23514",
        constraint: "chk_turns_reply",
      });
      expect(await turnRow(conv, a, { ...interrupted, user_message_id: "NULL" })).toEqual({
        code: "23514",
        constraint: "chk_turns_user_message",
      });
      expect(
        await turnRow(conv, a, {
          ...interrupted,
          interrupt_wake_id: `'wake-${randomUUID()}'`,
          deferred_ids: `ARRAY['${randomUUID()}']::uuid[]`,
        }),
      ).toEqual({ code: "23514", constraint: "chk_turns_settlement_wake" });
    });

    it("hold a released turn to its request before its user row, owing the wake", async () => {
      const conv = await seedConversation(tx);
      const a = await inbound(conv);
      const user = `'${await message(conv, "user", a)}'`;
      const released = {
        status: "'failed'",
        failure_kind: "'released'",
        batch_source: "'user'",
        interrupt_wake_id: `'wake-${randomUUID()}'`,
        settlement_wake: "'owed'",
      };
      const refused = { code: "23514", constraint: "chk_turns_released" };

      expect(await turnRow(conv, a, released)).toBeNull();
      expect(
        await turnRow(conv, a, {
          ...released,
          interrupt_wake_id: `'wake-${randomUUID()}'`,
          user_message_id: user,
        }),
      ).toEqual(refused);
      expect(await turnRow(conv, a, { ...released, interrupt_wake_id: "NULL" })).toEqual(refused);
      expect(
        await turnRow(conv, a, {
          ...released,
          interrupt_wake_id: `'wake-${randomUUID()}'`,
          settlement_wake: "'none'",
        }),
      ).toEqual({ code: "23514", constraint: "chk_turns_settlement_wake" });
    });

    it("refuse a request on a scheduled turn, and one wake on two turns", async () => {
      const conv = await seedConversation(tx);
      const [a, b] = [await inbound(conv), await inbound(conv)];

      expect(await turnRow(conv, a, { interrupt_wake_id: "'wake-1'" })).toEqual({
        code: "23514",
        constraint: "chk_turns_interrupt",
      });
      const failedUser = {
        status: "'failed'",
        failure_kind: "'released'",
        batch_source: "'user'",
        settlement_wake: "'owed'",
        interrupt_wake_id: "'wake-2'",
      };
      expect(await turnRow(conv, a, failedUser)).toBeNull();
      expect(await turnRow(conv, b, failedUser)).toEqual({
        code: "23505",
        constraint: "uq_turns_interrupt_wake",
      });
    });

    it("refuse a second held turn on a conversation whose turn is paused", async () => {
      const conv = await seedConversation(tx);
      const [a, b] = [await inbound(conv), await inbound(conv)];
      const paused = { status: "'paused'", pauses: "1", pause_reason: "'billing'" };

      expect(await turnRow(conv, a, paused)).toBeNull();
      expect(await turnRow(conv, b, {})).toEqual({ code: "23505", constraint: "uq_turns_open" });
      expect(await turnRow(conv, b, paused)).toEqual({
        code: "23505",
        constraint: "uq_turns_open",
      });
    });
  });
});

describe("insertOrRecoverPipelineTurn", () => {
  it("opens a pipeline turn over its prompt, and returns it to a repeat of the key", async () => {
    const conv = await seedConversation(tx);
    const promptInboundId = await inbound(conv, "pipeline");
    const open = () =>
      tx(async (trx) =>
        store.insertOrRecoverPipelineTurn(
          trx,
          expectDefined(await store.lockConversationForTurn(trx, conv.conversationId), "lock"),
          { executionKey: "pipeline-stage-runner:event-1", promptInboundId },
        ),
      );

    const first = await open();
    const again = await open();

    expect(first).toMatchObject({
      inserted: true,
      turn: {
        status: "open",
        batchSource: "pipeline",
        executionKey: "pipeline-stage-runner:event-1",
        inboundIds: [promptInboundId],
        deferredIds: [],
        pauses: 0,
      },
    });
    expect(again).toEqual({ inserted: false, turn: first.turn });
    // The prompt is claimed by no turn, as a chat turn's rows are.
    expect(await batchStatuses([promptInboundId])).toEqual([{ status: "exempt", turnId: null }]);
  });
});
