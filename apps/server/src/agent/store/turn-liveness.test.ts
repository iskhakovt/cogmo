import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleConversationStore } from "./conversations.js";
import { messages, orchestrationCutovers, turns } from "./schema.js";
import { DrizzleTranscriptStore } from "./transcript.js";
import { DrizzleTurnLivenessStore, type TurnLiveness } from "./turn-liveness.js";
import { DrizzleTurnStore } from "./turns.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleTurnLivenessStore();
const turnStore = new DrizzleTurnStore();

/** Slack for the time between a fixture's `Date.now()` and the read's `now()`. */
const SLACK_MS = 10_000;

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

type Seeded = Awaited<ReturnType<typeof seedConversation>>;

let seeded: Seeded | null = null;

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

const ago = (ms: number) => new Date(Date.now() - ms);
const MIN = 60_000;

async function cutoverAt(at: Date): Promise<void> {
  await db.insert(orchestrationCutovers).values({
    kind: "inngest_to_temporal",
    status: "done",
    namespaceId: "namespace-1",
    createdAt: at,
  });
}

async function inbound(
  conv: Seeded,
  createdAt: Date,
  over: { source: "scheduled" | "pipeline"; batchStatus: "pending" | "legacy" | "exempt" },
): Promise<string> {
  const row = expectDefined(
    (
      await db
        .insert(inboundMessages)
        .values({
          source: over.source,
          batchStatus: over.batchStatus,
          idempotencyKey: `${over.source}:${randomUUID()}`,
          conversationId: conv.conversationId,
          content: "prompt",
          platformTs: createdAt,
          createdAt,
        })
        .returning({ id: inboundMessages.id })
    )[0],
    "the inbound row",
  );
  return row.id;
}

const pending = (conv: Seeded, createdAt: Date) =>
  inbound(conv, createdAt, { source: "scheduled", batchStatus: "pending" });

/** An open turn on `ids`, claimed at `createdAt`. */
async function openTurn(conv: Seeded, ids: ReadonlyArray<string>, createdAt: Date) {
  const turn = await tx(async (trx) =>
    turnStore.admitTurn(
      trx,
      expectDefined(await turnStore.lockConversationForTurn(trx, conv.conversationId), "lock"),
      {
        executionKey: `inngest:${randomUUID()}`,
        batchSource: "scheduled",
        inboundIds: ids,
        deferredIds: [],
        probedCooldownEpoch: null,
      },
    ),
  );
  await db.update(turns).set({ createdAt }).where(eq(turns.id, turn.id));
  return turn;
}

/** An open turn on `ids`, paused once for `auth`, claimed at `createdAt`. */
async function pausedTurn(conv: Seeded, ids: ReadonlyArray<string>, createdAt: Date) {
  const turn = await openTurn(conv, ids, createdAt);
  const paused = await tx(async (trx) =>
    turnStore.pauseTurn(
      trx,
      expectDefined(await turnStore.lockConversationForTurn(trx, conv.conversationId), "lock"),
      turn.id,
      { reason: "auth", generation: 1 },
    ),
  );
  expect(paused.kind).toBe("paused");
  return turn;
}

async function reply(conv: Seeded, cursor: string, createdAt: Date): Promise<void> {
  const row = await tx((trx) =>
    new DrizzleTranscriptStore().insertMessage(trx, {
      conversationId: conv.conversationId,
      role: "assistant",
      content: "reply",
      ...conv.stamp,
      lastInboundMessageId: cursor,
      firstInboundMessageId: null,
    }),
  );
  await db.update(messages).set({ createdAt }).where(eq(messages.id, row.id));
}

async function coolDown(conv: Seeded, lastErroredAt: Date, cooldownSeconds: number) {
  await tx((trx) =>
    new DrizzleConversationStore().writeCooldownState(trx, conv.conversationId, {
      lastErroredAt: lastErroredAt.toISOString(),
      cooldownSeconds,
      consecutiveFailures: 1,
    }),
  );
}

const read = (): Promise<TurnLiveness> => tx((trx) => store.readTurnLiveness(trx));

function expectAge(ageMs: number | undefined, atLeastMs: number): void {
  const age = expectDefined(ageMs, "an age");
  expect(age).toBeGreaterThanOrEqual(atLeastMs);
  expect(age).toBeLessThan(atLeastMs + SLACK_MS);
}

describe("DrizzleTurnLivenessStore.readTurnLiveness", () => {
  it("reads nothing on an empty database", async () => {
    await cutoverAt(ago(60 * MIN));
    expect(await read()).toEqual({ openTurn: null, pausedTurn: null, waiting: null });
  });

  describe("the oldest paused turn", () => {
    it("is the paused turn claimed first, aged from its claim, and not an open turn", async () => {
      await cutoverAt(ago(60 * MIN));
      const a = await conversation();
      const b = await conversation();
      const c = await conversation();
      await pausedTurn(a, [await pending(a, ago(5 * MIN))], ago(4 * MIN));
      const older = await pausedTurn(b, [await pending(b, ago(40 * MIN))], ago(26 * 60 * MIN));
      const open = await openTurn(c, [await pending(c, ago(50 * MIN))], ago(45 * MIN));

      const found = await read();
      expect(found.pausedTurn).toMatchObject({
        conversationId: b.conversationId,
        turnId: older.id,
      });
      expectAge(found.pausedTurn?.ageMs, 26 * 60 * MIN);
      expect(found.openTurn).toMatchObject({ turnId: open.id });
    });

    it("leaves a paused turn out of the oldest open turn, and a resumed one out of the paused", async () => {
      await cutoverAt(ago(60 * MIN));
      const conv = await conversation();
      const turn = await pausedTurn(conv, [await pending(conv, ago(10 * MIN))], ago(9 * MIN));
      expect((await read()).openTurn).toBeNull();

      await tx(async (trx) =>
        turnStore.resumeTurn(
          trx,
          expectDefined(await turnStore.lockConversationForTurn(trx, conv.conversationId), "lock"),
          turn.id,
          1,
        ),
      );
      expect(await read()).toMatchObject({ openTurn: { turnId: turn.id }, pausedTurn: null });
    });
  });

  describe("the oldest open turn", () => {
    it("is the open turn claimed first, aged from its claim", async () => {
      await cutoverAt(ago(60 * MIN));
      const a = await conversation();
      const b = await conversation();
      await openTurn(a, [await pending(a, ago(5 * MIN))], ago(4 * MIN));
      const older = await openTurn(b, [await pending(b, ago(40 * MIN))], ago(31 * MIN));

      const { openTurn: found } = await read();
      expect(found).toMatchObject({ conversationId: b.conversationId, turnId: older.id });
      expectAge(found?.ageMs, 31 * MIN);
    });

    it("ages a resumed turn from its latest resume, ordering by it", async () => {
      await cutoverAt(ago(120 * MIN));
      const a = await conversation();
      const b = await conversation();
      const resumed = await pausedTurn(a, [await pending(a, ago(100 * MIN))], ago(90 * MIN));
      await tx(async (trx) =>
        turnStore.resumeTurn(
          trx,
          expectDefined(await turnStore.lockConversationForTurn(trx, a.conversationId), "lock"),
          resumed.id,
          1,
        ),
      );
      const older = await openTurn(b, [await pending(b, ago(20 * MIN))], ago(10 * MIN));

      const { openTurn: found } = await read();
      expect(found).toMatchObject({ conversationId: b.conversationId, turnId: older.id });
      expectAge(found?.ageMs, 10 * MIN);
    });

    it("leaves out a settled turn", async () => {
      await cutoverAt(ago(60 * MIN));
      const conv = await conversation();
      const other = await conversation();
      const turn = await openTurn(conv, [await pending(conv, ago(40 * MIN))], ago(35 * MIN));
      const open = await openTurn(other, [await pending(other, ago(6 * MIN))], ago(5 * MIN));
      await tx(async (trx) =>
        turnStore.failTurn(
          trx,
          expectDefined(await turnStore.lockConversationForTurn(trx, conv.conversationId), "lock"),
          turn.executionKey,
          "internal",
        ),
      );

      expect((await read()).openTurn).toMatchObject({ turnId: open.id });
    });
  });

  describe("the longest-waiting row", () => {
    it("reads a row created just after the cutover and not one just before it", async () => {
      const cutover = ago(30 * MIN);
      await cutoverAt(cutover);
      const before = await conversation();
      const after = await conversation();
      await pending(before, new Date(cutover.getTime() - 1_000));
      const id = await pending(after, new Date(cutover.getTime() + 1_000));

      const { waiting } = await read();
      expect(waiting).toMatchObject({ conversationId: after.conversationId, inboundId: id });
      expectAge(waiting?.ageMs, 30 * MIN - 1_000);
    });

    it("reads no row without a cutover", async () => {
      const conv = await conversation();
      await pending(conv, ago(30 * MIN));
      expect((await read()).waiting).toBeNull();
    });

    it("is the oldest pending row of the conversation that has waited longest", async () => {
      await cutoverAt(ago(60 * MIN));
      const a = await conversation();
      const b = await conversation();
      await pending(a, ago(10 * MIN));
      const oldest = await pending(b, ago(20 * MIN));
      await pending(b, ago(2 * MIN));

      const { waiting } = await read();
      expect(waiting).toMatchObject({ conversationId: b.conversationId, inboundId: oldest });
      expectAge(waiting?.ageMs, 20 * MIN);
    });

    it("leaves out legacy and exempt rows", async () => {
      await cutoverAt(ago(60 * MIN));
      const conv = await conversation();
      await inbound(conv, ago(30 * MIN), { source: "scheduled", batchStatus: "legacy" });
      await inbound(conv, ago(30 * MIN), { source: "pipeline", batchStatus: "exempt" });
      const counted = await pending(await conversation(), ago(5 * MIN));

      expect((await read()).waiting).toMatchObject({ inboundId: counted });
    });

    it("leaves out a conversation with an open turn, pending rows deferred to it included", async () => {
      await cutoverAt(ago(60 * MIN));
      const conv = await conversation();
      await openTurn(conv, [await pending(conv, ago(30 * MIN))], ago(29 * MIN));
      await pending(conv, ago(20 * MIN));
      const counted = await pending(await conversation(), ago(5 * MIN));

      expect((await read()).waiting).toMatchObject({ inboundId: counted });
    });

    it("leaves out a conversation with a paused turn, pending rows deferred to it included", async () => {
      await cutoverAt(ago(60 * MIN));
      const conv = await conversation();
      await pausedTurn(conv, [await pending(conv, ago(30 * MIN))], ago(29 * MIN));
      await pending(conv, ago(20 * MIN));
      const counted = await pending(await conversation(), ago(5 * MIN));

      expect((await read()).waiting).toMatchObject({ inboundId: counted });
    });

    it("leaves out a conversation in cooldown, and counts from the cooldown's end once it has ended", async () => {
      await cutoverAt(ago(60 * MIN));
      const cooling = await conversation();
      const lapsed = await conversation();
      await pending(cooling, ago(30 * MIN));
      await pending(lapsed, ago(30 * MIN));
      // Ends 5 s from now.
      await coolDown(cooling, ago(55_000), 60);
      // Ended 3 minutes ago.
      await coolDown(lapsed, ago(4 * MIN), 60);

      const { waiting } = await read();
      expect(waiting).toMatchObject({ conversationId: lapsed.conversationId });
      expectAge(waiting?.ageMs, 3 * MIN);
    });

    it("reads no row when its only conversation is in cooldown", async () => {
      await cutoverAt(ago(60 * MIN));
      const conv = await conversation();
      await pending(conv, ago(30 * MIN));
      await coolDown(conv, ago(55_000), 60);

      expect((await read()).waiting).toBeNull();
    });

    it("counts from the row, not from a later assistant row of the conversation", async () => {
      await cutoverAt(ago(60 * MIN));
      const conv = await conversation();
      const id = await pending(conv, ago(30 * MIN));
      // A pipeline stage's reply, persisted against its own inbound.
      const stage = await inbound(conv, ago(3 * MIN), {
        source: "pipeline",
        batchStatus: "exempt",
      });
      await reply(conv, stage, ago(1 * MIN));

      const { waiting } = await read();
      expect(waiting).toMatchObject({ conversationId: conv.conversationId, inboundId: id });
      expectAge(waiting?.ageMs, 30 * MIN);
    });

    it("orders conversations by their wait, not by their rows' age", async () => {
      await cutoverAt(ago(60 * MIN));
      const lapsed = await conversation();
      const quiet = await conversation();
      await pending(lapsed, ago(40 * MIN));
      // Ended 1 minute ago.
      await coolDown(lapsed, ago(2 * MIN), 60);
      const id = await pending(quiet, ago(10 * MIN));

      const { waiting } = await read();
      expect(waiting).toMatchObject({ conversationId: quiet.conversationId, inboundId: id });
      expectAge(waiting?.ageMs, 10 * MIN);
    });
  });
});
