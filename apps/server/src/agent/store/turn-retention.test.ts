import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation, seedSession } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages, replyDeliveries } from "../../transport/store/schema.js";
import { DrizzleConversationStore } from "./conversations.js";
import {
  type FrozenTurnInputsValue,
  turnInputs,
  turnIterations,
  turns,
  turnToolResults,
} from "./schema.js";
import { DrizzleTranscriptStore } from "./transcript.js";
import { DrizzleTurnRetentionStore } from "./turn-retention.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleTurnRetentionStore();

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

const CUTOFF = new Date("2026-11-21T00:00:00.000Z");
const OLD = new Date(CUTOFF.getTime() - 60_000);
const YOUNG = new Date(CUTOFF.getTime() + 60_000);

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
  const row = await tx((trx) =>
    new DrizzleTranscriptStore().insertMessage(trx, {
      conversationId: conv.conversationId,
      role: "assistant",
      content: "text",
      ...conv.stamp,
      lastInboundMessageId: expectDefined(inbound, "the inbound").id,
      firstInboundMessageId: null,
    }),
  );
  return row.id;
}

function frozenInputs(): FrozenTurnInputsValue {
  return {
    snapshot: { profileId: randomUUID(), model: "model-1", summarizationModel: "summarizer" },
    toolTable: "[]",
    voiceMode: false,
    coreMemoryScope: { kind: "classed", profileClass: "work", restricted: true },
    limits: {
      contextWindow: 200_000,
      maxOutputTokens: 8_000,
      contextWindowSource: "litellm",
      maxOutputTokensSource: "db",
      attachments: { requestBytes: 32_000_000, images: 100 },
      compaction: {
        clearToolResults: { triggerTokens: 100_000, keep: 5, clearAtLeastTokens: 10_000 },
        summarizeAboveTokens: 150_000,
        truncateAboveTokens: 180_000,
        skipCountingBelowTokens: 50_000,
      },
    },
    lastTokens: null,
    pins: {
      compactionCutoff: null,
      attachmentCutoff: null,
      prompt: { kind: "epoch", snapshotId: randomUUID() },
      viewRewrite: null,
    },
  };
}

type TurnShape =
  | { status: "open" }
  | { status: "paused" }
  | { status: "completed" }
  | { status: "interrupted" }
  | { status: "failed"; failureKind: "internal" | "abandoned" };

interface SeededTurn {
  id: string;
  replyId: string | null;
  conv: Seeded;
}

/**
 * A turn as the transitions leave it, claimed at `createdAt`, with its inputs,
 * one iteration holding one tool result, and, when completed, its reply.
 */
async function turn(shape: TurnShape, createdAt: Date): Promise<SeededTurn> {
  const conv = await conversation();
  const interrupted = shape.status === "interrupted";
  // An interrupted turn has its user row and reply, as a completed one does.
  const completed = shape.status === "completed" || interrupted;
  const abandoned = shape.status === "failed" && shape.failureKind === "abandoned";
  const userMessageId = completed ? await message(conv) : null;
  const replyId = completed ? await message(conv) : null;
  const [row] = await db
    .insert(turns)
    .values({
      executionKey: `handle-message:${randomUUID()}`,
      conversationId: conv.conversationId,
      status: shape.status,
      batchSource: "user",
      failureKind: shape.status === "failed" ? shape.failureKind : null,
      inboundIds: [randomUUID()],
      deferredIds: [],
      interruptWakeId: interrupted ? `inbound-ready-${randomUUID()}` : null,
      settlementWake: abandoned ? "owed" : "none",
      probedCooldownEpoch: null,
      userMessageId,
      replyMessageId: replyId,
      pauses: shape.status === "paused" ? 1 : 0,
      pauseReason: shape.status === "paused" ? "provider_unavailable" : null,
      createdAt,
    })
    .returning({ id: turns.id });
  const id = expectDefined(row, "the turn").id;
  await db.insert(turnInputs).values({ turnId: id, inputs: frozenInputs() });
  await db.insert(turnIterations).values({
    turnId: id,
    iteration: 1,
    lease: 1,
    status: shape.status === "open" || shape.status === "paused" ? "open" : "failed",
  });
  await db.insert(turnToolResults).values({
    turnId: id,
    iteration: 1,
    position: 0,
    lease: 1,
    toolUseId: "toolu_0",
    toolName: "web_search",
    status: "started",
  });
  return { id, replyId, conv };
}

async function delivery(
  replyMessageId: string,
  conv: Seeded,
  status: "owed" | "streamed" | "delivered",
  createdAt: Date,
): Promise<string> {
  const sessionId = await seedSession(tx, conv.conversationId);
  const [row] = await db
    .insert(replyDeliveries)
    .values({
      replyMessageId,
      ownerWorkflowId: `handle-message:${randomUUID()}`,
      sessionId,
      part: "text",
      status,
      createdAt,
    })
    .returning({ id: replyDeliveries.id });
  return expectDefined(row, "the delivery").id;
}

/** Each child table's row count for the turn. */
async function childRows(turnId: string) {
  const count = async (rows: Promise<ReadonlyArray<unknown>>) => (await rows).length;
  return {
    inputs: await count(db.select().from(turnInputs).where(eq(turnInputs.turnId, turnId))),
    iterations: await count(
      db.select().from(turnIterations).where(eq(turnIterations.turnId, turnId)),
    ),
    toolResults: await count(
      db.select().from(turnToolResults).where(eq(turnToolResults.turnId, turnId)),
    ),
  };
}

const NONE = { inputs: 0, iterations: 0, toolResults: 0 };
const ALL = { inputs: 1, iterations: 1, toolResults: 1 };

async function deliveryIds(ids: ReadonlyArray<string>): Promise<string[]> {
  const rows = await db
    .select({ id: replyDeliveries.id })
    .from(replyDeliveries)
    .where(inArray(replyDeliveries.id, [...ids]));
  return rows.map((row) => row.id).sort();
}

const sweep = (limit: number) =>
  tx((trx) => store.sweepTerminalTurns(trx, { createdBefore: CUTOFF, limit }));

describe("sweepTerminalTurns", () => {
  it("deletes an old terminal turn's child rows and its reply's rows past owed, keeping the turn", async () => {
    const done = await turn({ status: "completed" }, OLD);
    const replyId = expectDefined(done.replyId, "the reply");
    const streamed = await delivery(replyId, done.conv, "streamed", OLD);
    const delivered = await delivery(replyId, done.conv, "delivered", OLD);

    const swept = await sweep(10);

    expect(swept).toEqual({ turns: 1, deliveries: 2 });
    expect(await childRows(done.id)).toEqual(NONE);
    expect(await deliveryIds([streamed, delivered])).toEqual([]);
    expect(await db.select({ id: turns.id }).from(turns)).toEqual([{ id: done.id }]);
  });

  it("leaves a turn whole while its reply still has an owed row, which delivery rebuilds from its rows", async () => {
    const done = await turn({ status: "completed" }, OLD);
    const replyId = expectDefined(done.replyId, "the reply");
    const delivered = await delivery(replyId, done.conv, "delivered", OLD);
    const owed = await delivery(replyId, done.conv, "owed", OLD);

    const swept = await sweep(10);

    expect(swept).toEqual({ turns: 0, deliveries: 0 });
    expect(await childRows(done.id)).toEqual(ALL);
    expect(await deliveryIds([delivered, owed])).toEqual([delivered, owed].sort());
  });

  it("sweeps an abandoned turn at any age and keeps open, young and other failed turns", async () => {
    const abandoned = await turn({ status: "failed", failureKind: "abandoned" }, YOUNG);
    const open = await turn({ status: "open" }, OLD);
    const young = await turn({ status: "completed" }, YOUNG);
    const youngDelivered = await delivery(
      expectDefined(young.replyId, "the reply"),
      young.conv,
      "delivered",
      OLD,
    );
    const failedYoung = await turn({ status: "failed", failureKind: "internal" }, YOUNG);
    const failedOld = await turn({ status: "failed", failureKind: "internal" }, OLD);

    const swept = await sweep(10);

    expect(swept.turns).toBe(2);
    expect(await childRows(abandoned.id)).toEqual(NONE);
    expect(await childRows(failedOld.id)).toEqual(NONE);
    expect(await childRows(open.id)).toEqual(ALL);
    expect(await childRows(young.id)).toEqual(ALL);
    expect(await childRows(failedYoung.id)).toEqual(ALL);
    expect(await deliveryIds([youngDelivered])).toEqual([youngDelivered]);
  });

  it("sweeps an old interrupted turn", async () => {
    const interrupted = await turn({ status: "interrupted" }, OLD);

    expect((await sweep(10)).turns).toBe(1);
    expect(await childRows(interrupted.id)).toEqual(NONE);
  });

  it("keeps an old paused turn whole: it holds its conversation", async () => {
    const paused = await turn({ status: "paused" }, OLD);

    const swept = await sweep(10);

    expect(swept.turns).toBe(0);
    expect(await childRows(paused.id)).toEqual(ALL);
  });

  it("sweeps oldest first up to the limit, and passes over a turn it already swept", async () => {
    const first = await turn({ status: "completed" }, OLD);
    const second = await turn({ status: "completed" }, OLD);

    expect((await sweep(1)).turns).toBe(1);
    expect(await childRows(first.id)).toEqual(NONE);
    expect(await childRows(second.id)).toEqual(ALL);

    expect((await sweep(1)).turns).toBe(1);
    expect(await childRows(second.id)).toEqual(NONE);

    expect(await sweep(1)).toEqual({ turns: 0, deliveries: 0 });
  });

  it("sweeps a turn whose only rows left are its reply's past owed", async () => {
    const done = await turn({ status: "completed" }, OLD);
    const delivered = await delivery(
      expectDefined(done.replyId, "the reply"),
      done.conv,
      "delivered",
      OLD,
    );
    await db.delete(turnToolResults).where(eq(turnToolResults.turnId, done.id));
    await db.delete(turnIterations).where(eq(turnIterations.turnId, done.id));
    await db.delete(turnInputs).where(eq(turnInputs.turnId, done.id));

    expect(await sweep(10)).toEqual({ turns: 1, deliveries: 1 });
    expect(await deliveryIds([delivered])).toEqual([]);
  });
});

describe("listAgedDeliveries", () => {
  it("reads rows of any status created before the cutoff, in id order, past the cursor", async () => {
    const done = await turn({ status: "completed" }, OLD);
    const replyId = expectDefined(done.replyId, "the reply");
    const owed = await delivery(replyId, done.conv, "owed", OLD);
    const delivered = await delivery(replyId, done.conv, "delivered", OLD);
    await delivery(replyId, done.conv, "owed", YOUNG);

    const all = await tx((trx) =>
      store.listAgedDeliveries(trx, { createdBefore: CUTOFF, afterId: null, limit: 10 }),
    );
    const first = await tx((trx) =>
      store.listAgedDeliveries(trx, { createdBefore: CUTOFF, afterId: null, limit: 1 }),
    );
    const rest = await tx((trx) =>
      store.listAgedDeliveries(trx, { createdBefore: CUTOFF, afterId: owed, limit: 10 }),
    );

    expect(all.map((row) => row.deliveryId)).toEqual([owed, delivered]);
    expect(first.map((row) => row.deliveryId)).toEqual([owed]);
    expect(rest.map((row) => row.deliveryId)).toEqual([delivered]);
    expect(expectDefined(all[0], "the first row").ownerWorkflowId).toMatch(/^handle-message:/);
  });
});

describe("deleteAgedDeliveries", () => {
  it("deletes the listed rows still before the cutoff and counts the owed among them", async () => {
    const done = await turn({ status: "completed" }, OLD);
    const replyId = expectDefined(done.replyId, "the reply");
    const owed = await delivery(replyId, done.conv, "owed", OLD);
    const delivered = await delivery(replyId, done.conv, "delivered", OLD);
    const young = await delivery(replyId, done.conv, "owed", YOUNG);
    const unlisted = await delivery(replyId, done.conv, "owed", OLD);

    const deleted = await tx((trx) =>
      store.deleteAgedDeliveries(trx, {
        deliveryIds: [owed, delivered, young],
        createdBefore: CUTOFF,
      }),
    );

    expect(deleted).toEqual({ deleted: 2, owed: 1 });
    expect(await deliveryIds([owed, delivered, young, unlisted])).toEqual([young, unlisted].sort());
    expect(
      await tx((trx) =>
        store.deleteAgedDeliveries(trx, { deliveryIds: [], createdBefore: CUTOFF }),
      ),
    ).toEqual({ deleted: 0, owed: 0 });
  });
});
