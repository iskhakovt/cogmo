import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transaction, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents as owedEventsTable } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleTurnStore, type LockedConversation, type Turn } from "../store/turns.js";
import { recordTurnResume } from "./record-turn-resume.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const turnStore = new DrizzleTurnStore();
const owedEvents = new DrizzleOwedEventStore();
const deps = { turnStore, owedEvents };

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

/** The conversation write, as every transition's transaction opens. */
async function lock(trx: Transaction, conv: Seeded): Promise<LockedConversation> {
  return expectDefined(
    await turnStore.lockConversationForTurn(trx, conv.conversationId),
    "the conversation",
  );
}

async function admitOpenTurn(conv: Seeded): Promise<Turn> {
  const [row] = await db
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
  const inboundId = expectDefined(row, "the inbound row").id;
  return tx(async (trx) =>
    turnStore.admitTurn(trx, await lock(trx, conv), {
      executionKey: `temporal:${randomUUID()}`,
      batchSource: "scheduled",
      inboundIds: [inboundId],
      deferredIds: [],
      probedCooldownEpoch: null,
    }),
  );
}

async function pause(conv: Seeded, turnId: string, generation: number) {
  const paused = await tx(async (trx) =>
    turnStore.pauseTurn(trx, await lock(trx, conv), turnId, {
      reason: "provider_unavailable",
      generation,
    }),
  );
  assertKind(paused, "paused");
}

async function resume(conv: Seeded, turnId: string, generation: number) {
  const resumed = await tx(async (trx) =>
    turnStore.resumeTurn(trx, await lock(trx, conv), turnId, generation),
  );
  assertKind(resumed, "resumed");
}

function repair(conv: Seeded) {
  return tx((trx) => recordTurnResume(deps, trx, { conversationId: conv.conversationId }));
}

async function owedRows() {
  return db
    .select({ eventId: owedEventsTable.eventId, event: owedEventsTable.event })
    .from(owedEventsTable)
    .orderBy(owedEventsTable.eventId);
}

describe("recordTurnResume", () => {
  it("records one owed turn/resume.requested per generation, however often it runs", async () => {
    const conv = await seedConversation(tx);
    const turn = await admitOpenTurn(conv);
    await pause(conv, turn.id, 1);

    const first = await repair(conv);
    const second = await repair(conv);

    const eventId = `turn-resume-${turn.id}-1`;
    expect(first).toEqual({ kind: "requested", turnId: turn.id, generation: 1, eventId });
    expect(second).toEqual(first);
    expect(await owedRows()).toEqual([
      {
        eventId,
        event: {
          name: "turn/resume.requested",
          data: { conversationId: conv.conversationId, turnId: turn.id, generation: 1 },
        },
      },
    ]);
  });

  it("builds the event from the turn's conversation id, however the caller spells it", async () => {
    const conv = await seedConversation(tx);
    const turn = await admitOpenTurn(conv);
    await pause(conv, turn.id, 1);

    const first = await repair(conv);
    const upper = await tx((trx) =>
      recordTurnResume(deps, trx, { conversationId: conv.conversationId.toUpperCase() }),
    );

    expect(upper).toEqual(first);
    expect((await owedRows()).map(({ event }) => event)).toEqual([
      {
        name: "turn/resume.requested",
        data: { conversationId: conv.conversationId, turnId: turn.id, generation: 1 },
      },
    ]);
  });

  it("records the next generation's event once the turn pauses again", async () => {
    const conv = await seedConversation(tx);
    const turn = await admitOpenTurn(conv);
    await pause(conv, turn.id, 1);
    await repair(conv);
    await resume(conv, turn.id, 1);
    await pause(conv, turn.id, 2);

    expect(await repair(conv)).toMatchObject({ kind: "requested", generation: 2 });
    expect((await owedRows()).map(({ eventId }) => eventId)).toEqual([
      `turn-resume-${turn.id}-1`,
      `turn-resume-${turn.id}-2`,
    ]);
  });

  it("records nothing for a conversation with no held turn", async () => {
    const conv = await seedConversation(tx);

    expect(await repair(conv)).toEqual({ kind: "not_paused" });
    expect(await owedRows()).toEqual([]);
  });

  it("records nothing for an open turn", async () => {
    const conv = await seedConversation(tx);
    await admitOpenTurn(conv);

    expect(await repair(conv)).toEqual({ kind: "not_paused" });
    expect(await owedRows()).toEqual([]);
  });

  it("returns refused when the generation's row waits for an operator", async () => {
    const conv = await seedConversation(tx);
    const turn = await admitOpenTurn(conv);
    await pause(conv, turn.id, 1);
    const first = await repair(conv);
    assertKind(first, "requested");
    const [due] = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 1 }));
    const row = expectDefined(due, "the owed row");
    assertKind(row, "parsed");
    await tx((trx) =>
      owedEvents.refuse(trx, row.row.id, { reason: "invalid_event", issues: "test" }),
    );

    expect(await repair(conv)).toEqual({
      kind: "refused",
      turnId: turn.id,
      generation: 1,
      eventId: first.eventId,
      reason: "invalid_event",
    });
  });
});
