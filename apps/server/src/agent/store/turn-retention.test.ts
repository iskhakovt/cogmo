import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation, seedSession } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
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
import { DrizzleTurnRetentionStore, type SweepCutoffs } from "./turn-retention.js";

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

/** Tool rows are inserted at the test's own time, so this passes them all. */
const LATER = new Date("2100-01-01T00:00:00.000Z");
const CUTOFFS = { createdBefore: CUTOFF, toolRowsBefore: LATER };

const list = (limit: number, cutoffs: SweepCutoffs, afterId: string | null) =>
  tx((trx) => store.listSweepableTurns(trx, { ...cutoffs, afterId, limit }));

const sweepTurns = (turnIds: ReadonlyArray<string>) =>
  tx((trx) => store.sweepTerminalTurns(trx, { ...CUTOFFS, turnIds }));

/** One page read and swept. */
const sweep = async (limit: number) =>
  sweepTurns((await list(limit, CUTOFFS, null)).map((t) => t.turnId));

/** The turn's one tool row, as another tool's call created at another time. */
async function toolRow(turnId: string, toolName: string, createdAt: Date): Promise<void> {
  await db
    .update(turnToolResults)
    .set({ toolName, createdAt })
    .where(eq(turnToolResults.turnId, turnId));
}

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

describe("listSweepableTurns", () => {
  it("pages in id order past the cursor, telling which turns called a tool that writes objects", async () => {
    const plain = await turn({ status: "completed" }, OLD);
    const image = await turn({ status: "completed" }, OLD);
    await toolRow(image.id, "generate_image", OLD);
    const document = await turn({ status: "completed" }, OLD);
    await toolRow(document.id, "send_document", OLD);

    const first = await list(2, CUTOFFS, null);

    expect(first).toEqual([
      { turnId: plain.id, mayHoldObjects: false },
      { turnId: image.id, mayHoldObjects: true },
    ]);
    expect(await list(2, CUTOFFS, image.id)).toEqual([
      { turnId: document.id, mayHoldObjects: true },
    ]);
  });

  it("holds a turn that wrote objects until its newest tool row passes the wait, and no other turn", async () => {
    const cutoffs = { createdBefore: CUTOFF, toolRowsBefore: CUTOFF };
    const abandoned = { status: "failed", failureKind: "abandoned" } as const;
    const plain = await turn(abandoned, YOUNG);
    await toolRow(plain.id, "web_search", YOUNG);
    const waited = await turn(abandoned, YOUNG);
    await toolRow(waited.id, "generate_image", OLD);
    const young = await turn(abandoned, YOUNG);
    await toolRow(young.id, "generate_image", CUTOFF);
    // Its image call is old; its newest call isn't.
    const mixed = await turn({ status: "completed" }, OLD);
    await toolRow(mixed.id, "send_document", OLD);
    await db.insert(turnToolResults).values({
      turnId: mixed.id,
      iteration: 1,
      position: 1,
      lease: 1,
      toolUseId: "toolu_1",
      toolName: "web_search",
      status: "started",
      createdAt: YOUNG,
    });

    expect((await list(10, cutoffs, null)).map((t) => t.turnId)).toEqual([plain.id, waited.id]);
  });
});

describe("readSettledToolCalls", () => {
  it("reads a turn's settled calls of every outcome with the text the model read, and no other call", async () => {
    const done = await turn({ status: "completed" }, OLD);
    const other = await turn({ status: "completed" }, OLD);
    const outcomes = [
      { kind: "ok", content: "content" },
      { kind: "rejected", message: "rejection" },
      { kind: "error", message: "thrown" },
      { kind: "unknown" },
    ] as const;
    for (const turnId of [done.id, other.id]) {
      await db.insert(turnToolResults).values(
        outcomes.map((outcome, index) => ({
          turnId,
          iteration: 1,
          position: index + 1,
          lease: 11 + index,
          toolUseId: `toolu_${index + 1}`,
          toolName: "generate_image",
          status: "settled" as const,
          outcome,
        })),
      );
    }

    const read = await tx((trx) =>
      store.readSettledToolCalls(trx, { ...CUTOFFS, turnId: done.id }),
    );

    assertKind(read, "present");
    expect([...read.settled].sort((a, b) => a.position - b.position)).toEqual([
      { iteration: 1, position: 1, lease: 11, text: "content" },
      { iteration: 1, position: 2, lease: 12, text: "rejection" },
      { iteration: 1, position: 3, lease: 13, text: "thrown" },
      { iteration: 1, position: 4, lease: 14, text: null },
    ]);
  });

  it("tells a turn with no settled call from one whose rows are gone or that may not be swept", async () => {
    const read = (turnId: string) =>
      tx((trx) => store.readSettledToolCalls(trx, { ...CUTOFFS, turnId }));
    const done = await turn({ status: "completed" }, OLD);
    await toolRow(done.id, "generate_image", OLD);
    const open = await turn({ status: "open" }, OLD);
    await toolRow(open.id, "generate_image", OLD);
    const plain = await turn({ status: "completed" }, OLD);

    expect(await read(done.id)).toEqual({ kind: "present", settled: [] });
    expect(await read(open.id)).toEqual({ kind: "gone" });
    expect(await read(plain.id)).toEqual({ kind: "gone" });

    expect((await sweepTurns([done.id])).turns).toBe(1);
    expect(await read(done.id)).toEqual({ kind: "gone" });
  });
});

describe("sweepTerminalTurns after the read", () => {
  const cases: ReadonlyArray<[string, (done: SeededTurn) => Promise<unknown>]> = [
    [
      "left its terminal status",
      (done) =>
        db.update(turns).set({ status: "open", replyMessageId: null }).where(eq(turns.id, done.id)),
    ],
    [
      "is past the cutoff no more",
      (done) => db.update(turns).set({ createdAt: YOUNG }).where(eq(turns.id, done.id)),
    ],
    [
      "owes its reply",
      (done) => delivery(expectDefined(done.replyId, "the reply"), done.conv, "owed", OLD),
    ],
    [
      "has a younger tool row",
      (done) => toolRow(done.id, "generate_image", new Date(LATER.getTime() + 1)),
    ],
  ];

  it.each(cases)(
    "keeps the rows of a turn that meanwhile %s, and sweeps the rest",
    async (_, change) => {
      const changed = await turn({ status: "completed" }, OLD);
      const same = await turn({ status: "completed" }, OLD);
      const read = (await list(10, CUTOFFS, null)).map((t) => t.turnId);
      expect(read).toEqual([changed.id, same.id]);
      await change(changed);

      expect((await sweepTurns(read)).turns).toBe(1);

      expect(await childRows(changed.id)).toEqual(ALL);
      expect(await childRows(same.id)).toEqual(NONE);
    },
  );

  it("sweeps only the turns it is given", async () => {
    const kept = await turn({ status: "completed" }, OLD);
    const swept = await turn({ status: "completed" }, OLD);

    expect((await sweepTurns([swept.id])).turns).toBe(1);
    expect((await sweepTurns([])).turns).toBe(0);

    expect(await childRows(kept.id)).toEqual(ALL);
    expect(await childRows(swept.id)).toEqual(NONE);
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
