import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { OwedEventSchema } from "../../temporal/owed/events.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { openPipelineTurn } from "../../test/turn-preparation.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { turnFailedWriteKey } from "../handle-message/turn-activities.js";
import { DrizzleStageRunStore } from "../pipeline/store/stage-runs.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, turnFailureKind, turnIterations, turns } from "../store/schema.js";
import { admitWake, type Wake } from "./admit-wake.js";
import { type FailTurnDeps, failTurn } from "./fail-turn.js";
import { recordTurnUserMessage } from "./record-turn-user-message.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const agentStore = new DrizzleAgentStore();
const owedEventStore = new DrizzleOwedEventStore();
const relay = { wake: async () => undefined };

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

function deps(): FailTurnDeps {
  return {
    runInTx: tx,
    turnStore: agentStore,
    conversationStore: agentStore,
    owedEvents: owedEventStore,
    stageRuns: new DrizzleStageRunStore(),
    relay,
  };
}

async function scheduledInbound(conv: Seeded): Promise<string> {
  const [row] = await db
    .insert(inboundMessages)
    .values({
      source: "scheduled",
      batchStatus: "pending",
      idempotencyKey: `scheduled:${randomUUID()}`,
      conversationId: conv.conversationId,
      content: "fire",
      platformTs: new Date(),
    })
    .returning({ id: inboundMessages.id });
  return expectDefined(row, "inbound row").id;
}

/** The settlement wake of `turnId`, admitted. */
async function settle(conv: Seeded, turnId: string) {
  return (await wake(conv, { origin: "settlement", turnId })).admission;
}

/** A wake's admission under a fresh execution key: a window's unless given. */
async function wake(conv: Seeded, origin: Wake = { origin: "window", triggerInboundId: null }) {
  const executionKey = `handle-message:${randomUUID()}`;
  const admission = (
    await admitWake(
      {
        runInTx: tx,
        turnStore: agentStore,
        owedEvents: owedEventStore,
        relay: { wake: async () => undefined },
      },
      {
        conversationId: conv.conversationId,
        executionKey,
        wake: origin,
      },
    )
  )._unsafeUnwrap();
  return { executionKey, admission };
}

/** A pending row admitted into a new open turn. */
async function openTurn(conv: Seeded) {
  const row = await scheduledInbound(conv);
  const { executionKey, admission } = await wake(conv);
  assertKind(admission, "admitted");
  return { executionKey, turnId: admission.turn.id, row };
}

function fail(
  conv: Seeded,
  executionKey: string,
  kind: Parameters<typeof failTurn>[1]["kind"],
  writeKey = turnFailedWriteKey(executionKey),
) {
  return failTurn(deps(), { conversationId: conv.conversationId, executionKey, kind, writeKey });
}

async function cooldown(conv: Seeded) {
  const [row] = await db
    .select({ cooldownState: conversations.cooldownState })
    .from(conversations)
    .where(eq(conversations.id, conv.conversationId));
  return row?.cooldownState ?? null;
}

/** Ages the conversation's cooldown past its end, keeping its keys, so a wake admits again. */
async function lapse(conv: Seeded): Promise<void> {
  const state = expectDefined(await cooldown(conv), "the cooldown");
  await tx((trx) =>
    agentStore.writeCooldownState(trx, conv.conversationId, {
      ...state,
      lastErroredAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    }),
  );
}

async function owed() {
  const rows = await db.select().from(owedEvents).orderBy(owedEvents.eventId);
  return rows.map((row) => ({ id: row.eventId, ...OwedEventSchema.parse(row.event) }));
}

async function turnRow(turnId: string) {
  const [row] = await db.select().from(turns).where(eq(turns.id, turnId));
  return expectDefined(row, "the turn");
}

describe("failTurn", () => {
  it.each([
    ["internal", "bug"],
    ["bad_request", "B"],
    ["auth", "B"],
    ["billing", "B"],
    ["provider_unavailable", "A"],
    ["timed_out", "A"],
  ] as const)(
    "%s fails the open turn, arms the cooldown as %s and owes the lapse wake",
    async (kind, causeClass) => {
      const conv = await seedConversation(tx);
      const { executionKey, turnId, row } = await openTurn(conv);
      const writeKey = turnFailedWriteKey(executionKey);

      const verdict = (await fail(conv, executionKey, kind))._unsafeUnwrap();

      assertKind(verdict, "armed");
      expect(verdict).toMatchObject({
        turnId,
        cooldownSeconds: 60,
        consecutiveFailures: 1,
        causeClass,
      });
      expect(await cooldown(conv)).toEqual({
        lastErroredAt: verdict.lastErroredAt,
        cooldownSeconds: 60,
        consecutiveFailures: 1,
        writeKey,
      });
      expect(await turnRow(turnId)).toMatchObject({
        status: "failed",
        failureKind: kind,
        settlementWake: "none",
      });
      const [inbound] = await db.select().from(inboundMessages).where(eq(inboundMessages.id, row));
      expect(inbound).toMatchObject({ batchStatus: "pending", turnId: null });
      expect(await owed()).toEqual([
        {
          id: `cooldown-lapse-armed-${writeKey}`,
          name: "conversation/cooldown/lapse-armed",
          data: {
            conversationId: conv.conversationId,
            writeKey,
            cooldownSeconds: 60,
            maxChecks: 5,
            minRecheckMs: 1_000,
          },
        },
      ]);
    },
  );

  it.each(["cancelled", "terminated", "operator"] as const)(
    "%s fails the open turn and arms nothing",
    async (kind) => {
      const conv = await seedConversation(tx);
      const { executionKey, turnId } = await openTurn(conv);

      expect((await fail(conv, executionKey, kind))._unsafeUnwrap()).toEqual({
        kind: "failed",
        turnId,
        stageRun: null,
      });
      expect(await cooldown(conv)).toBeNull();
      expect(await turnRow(turnId)).toMatchObject({ failureKind: kind, settlementWake: "none" });
      expect(await owed()).toEqual([]);
    },
  );

  it("abandoned arms nothing and owes the settlement wake for the turn's own rows", async () => {
    const conv = await seedConversation(tx);
    const { executionKey, turnId } = await openTurn(conv);

    expect((await fail(conv, executionKey, "abandoned"))._unsafeUnwrap()).toEqual({
      kind: "failed",
      turnId,
      stageRun: null,
    });
    expect(await cooldown(conv)).toBeNull();
    expect(await turnRow(turnId)).toMatchObject({ settlementWake: "owed" });
    expect(await owed()).toEqual([
      {
        id: `turn-settled-${turnId}`,
        name: "inbound/ready",
        data: {
          conversationId: conv.conversationId,
          triggerInboundId: null,
          origin: "settlement",
          turnId,
        },
      },
    ]);
  });

  it("owes the settlement wake for rows deferred to an arming kind's turn, beside the lapse wake", async () => {
    const conv = await seedConversation(tx);
    const { executionKey, turnId } = await openTurn(conv);
    const deferred = await scheduledInbound(conv);
    assertKind((await wake(conv)).admission, "deferred");

    assertKind((await fail(conv, executionKey, "internal"))._unsafeUnwrap(), "armed");

    expect(await turnRow(turnId)).toMatchObject({
      settlementWake: "owed",
      deferredIds: [deferred],
    });
    expect((await owed()).map((event) => event.id)).toEqual([
      `cooldown-lapse-armed-${turnFailedWriteKey(executionKey)}`,
      `turn-settled-${turnId}`,
    ]);
  });

  // Every kind Fail takes: `released` is the interrupt's and `rows_deleted` admission's.
  it.each(turnFailureKind.enumValues.filter((k) => k !== "released" && k !== "rows_deleted"))(
    "%s fails a pipeline turn as failed, its replay too, touching no cooldown and no own row",
    async (kind) => {
      const conv = await seedConversation(tx);
      const turn = await openPipelineTurn(db, tx, conv.conversationId);
      // No run names the turn.
      const verdict = { kind: "failed", turnId: turn.id, stageRun: { kind: "left" } };

      expect((await fail(conv, turn.executionKey, kind))._unsafeUnwrap()).toEqual(verdict);
      expect((await fail(conv, turn.executionKey, kind))._unsafeUnwrap()).toEqual(verdict);

      expect(await cooldown(conv)).toBeNull();
      const [prompt] = await db.select().from(inboundMessages);
      expect(prompt).toMatchObject({ batchStatus: "exempt", turnId: null });
      expect((await owed()).map((event) => event.id)).toEqual(
        kind === "abandoned" ? [`turn-settled-${turn.id}`] : [],
      );
    },
  );

  it("keeps a chat turn's cooldown as a pipeline turn fails", async () => {
    const conv = await seedConversation(tx);
    const { executionKey } = await openTurn(conv);
    assertKind((await fail(conv, executionKey, "internal"))._unsafeUnwrap(), "armed");
    const armed = await cooldown(conv);
    await lapse(conv);
    const lapsed = await cooldown(conv);
    expect(lapsed).not.toEqual(armed);
    const turn = await openPipelineTurn(db, tx, conv.conversationId);

    expect((await fail(conv, turn.executionKey, "internal"))._unsafeUnwrap()).toEqual({
      kind: "failed",
      turnId: turn.id,
      stageRun: { kind: "left" },
    });

    expect(await cooldown(conv)).toEqual(lapsed);
  });

  it("wakes the rows deferred to a failed pipeline turn, which a settlement wake admits", async () => {
    const conv = await seedConversation(tx);
    const turn = await openPipelineTurn(db, tx, conv.conversationId);
    const deferred = await scheduledInbound(conv);
    assertKind((await wake(conv)).admission, "deferred");

    (await fail(conv, turn.executionKey, "internal"))._unsafeUnwrap();

    expect((await owed()).map((event) => event.id)).toEqual([`turn-settled-${turn.id}`]);
    const admission = await settle(conv, turn.id);
    assertKind(admission, "admitted");
    expect(admission.turn.rows.map((row) => row.id)).toEqual([deferred]);
  });

  it("owes an abandoned pipeline turn's settlement wake, which admits nothing", async () => {
    const conv = await seedConversation(tx);
    const turn = await openPipelineTurn(db, tx, conv.conversationId);

    (await fail(conv, turn.executionKey, "abandoned"))._unsafeUnwrap();

    expect(await settle(conv, turn.id)).toEqual({ kind: "none" });
    expect(await turnRow(turn.id)).toMatchObject({ settlementWake: "consumed" });
  });

  it("closes the turn's open iteration in the same transaction", async () => {
    const conv = await seedConversation(tx);
    const { executionKey, turnId } = await openTurn(conv);
    assertKind(
      await tx((trx) => agentStore.claimIteration(trx, { turnId, iteration: 1, lease: 11 })),
      "claimed",
    );

    (await fail(conv, executionKey, "internal"))._unsafeUnwrap();

    const iterations = await db
      .select({ status: turnIterations.status })
      .from(turnIterations)
      .where(eq(turnIterations.turnId, turnId));
    expect(iterations).toEqual([{ status: "failed" }]);
  });

  it("fails a paused turn as an open one: its reason cleared, the cooldown armed, its open iteration closed, the deferred rows' wake owed", async () => {
    const conv = await seedConversation(tx);
    const { executionKey, turnId, row } = await openTurn(conv);
    const deferred = await scheduledInbound(conv);
    assertKind((await wake(conv)).admission, "deferred");
    assertKind(
      await tx((trx) => agentStore.claimIteration(trx, { turnId, iteration: 1, lease: 11 })),
      "claimed",
    );
    await tx(async (trx) => {
      const locked = expectDefined(
        await agentStore.lockConversationForTurn(trx, conv.conversationId),
        "the conversation",
      );
      assertKind(
        await agentStore.pauseTurn(trx, locked, turnId, {
          reason: "provider_unavailable",
          generation: 1,
        }),
        "paused",
      );
    });

    const verdict = (await fail(conv, executionKey, "provider_unavailable"))._unsafeUnwrap();

    assertKind(verdict, "armed");
    expect(verdict).toMatchObject({ turnId, consecutiveFailures: 1, causeClass: "A" });
    expect(await turnRow(turnId)).toMatchObject({
      status: "failed",
      failureKind: "provider_unavailable",
      pauseReason: null,
      pauses: 1,
      settlementWake: "owed",
      deferredIds: [deferred],
    });
    const [inbound] = await db.select().from(inboundMessages).where(eq(inboundMessages.id, row));
    expect(inbound).toMatchObject({ batchStatus: "pending", turnId: null });
    const iterations = await db
      .select({ status: turnIterations.status })
      .from(turnIterations)
      .where(eq(turnIterations.turnId, turnId));
    expect(iterations).toEqual([{ status: "failed" }]);
    expect((await owed()).map((event) => event.id)).toEqual([
      `cooldown-lapse-armed-${turnFailedWriteKey(executionKey)}`,
      `turn-settled-${turnId}`,
    ]);
  });

  it("operator fails a paused turn arming nothing: its reason cleared, its own rows pending, the deferred rows' wake owed", async () => {
    const conv = await seedConversation(tx);
    const { executionKey, turnId, row } = await openTurn(conv);
    const deferred = await scheduledInbound(conv);
    assertKind((await wake(conv)).admission, "deferred");
    await tx(async (trx) => {
      const locked = expectDefined(
        await agentStore.lockConversationForTurn(trx, conv.conversationId),
        "the conversation",
      );
      assertKind(
        await agentStore.pauseTurn(trx, locked, turnId, { reason: "billing", generation: 1 }),
        "paused",
      );
    });

    expect((await fail(conv, executionKey, "operator"))._unsafeUnwrap()).toEqual({
      kind: "failed",
      turnId,
      stageRun: null,
    });

    expect(await cooldown(conv)).toBeNull();
    expect(await turnRow(turnId)).toMatchObject({
      status: "failed",
      failureKind: "operator",
      pauseReason: null,
      settlementWake: "owed",
      deferredIds: [deferred],
    });
    const [inbound] = await db.select().from(inboundMessages).where(eq(inboundMessages.id, row));
    expect(inbound).toMatchObject({ batchStatus: "pending", turnId: null });
    expect((await owed()).map((event) => event.id)).toEqual([`turn-settled-${turnId}`]);
  });

  it("doubles the cooldown for a streak's second failure, owing no lapse wake", async () => {
    const conv = await seedConversation(tx);
    const first = await openTurn(conv);
    assertKind((await fail(conv, first.executionKey, "internal"))._unsafeUnwrap(), "armed");
    await lapse(conv);
    await db.delete(owedEvents);
    const second = await openTurn(conv);

    const verdict = (await fail(conv, second.executionKey, "provider_unavailable"))._unsafeUnwrap();

    assertKind(verdict, "armed");
    expect(verdict).toMatchObject({
      turnId: second.turnId,
      cooldownSeconds: 120,
      consecutiveFailures: 2,
      causeClass: "A",
    });
    expect(await cooldown(conv)).toMatchObject({
      writeKey: turnFailedWriteKey(second.executionKey),
      priorWriteKeys: [turnFailedWriteKey(first.executionKey)],
    });
    expect(await owed()).toEqual([]);
  });

  it("replays a committed arming write with its recorded blob and turn, writing nothing", async () => {
    const conv = await seedConversation(tx);
    const { executionKey } = await openTurn(conv);
    const first = (await fail(conv, executionKey, "internal"))._unsafeUnwrap();
    const before = { cooldown: await cooldown(conv), owed: await owed() };

    const replayed = (await fail(conv, executionKey, "internal"))._unsafeUnwrap();

    expect(replayed).toEqual(first);
    expect({ cooldown: await cooldown(conv), owed: await owed() }).toEqual(before);
  });

  it("replays a committed non-arming write as failed for the key's turn", async () => {
    const conv = await seedConversation(tx);
    const { executionKey, turnId } = await openTurn(conv);
    (await fail(conv, executionKey, "abandoned"))._unsafeUnwrap();

    expect((await fail(conv, executionKey, "abandoned"))._unsafeUnwrap()).toEqual({
      kind: "failed",
      turnId,
      stageRun: null,
    });
    expect(await owed()).toHaveLength(1);
  });

  it("returns no_turn and writes nothing when no turn holds the key", async () => {
    const conv = await seedConversation(tx);

    const verdict = (await fail(conv, "handle-message:never-admitted", "internal"))._unsafeUnwrap();

    expect(verdict).toEqual({ kind: "no_turn" });
    expect(await cooldown(conv)).toBeNull();
    expect(await owed()).toEqual([]);
  });

  it("returns settled and writes nothing for a turn whose reply committed", async () => {
    const conv = await seedConversation(tx);
    const { executionKey, turnId, row } = await openTurn(conv);
    await recordTurnUserMessage(
      { runInTx: tx, turnStore: agentStore, transcriptStore: agentStore },
      {
        conversationId: conv.conversationId,
        turnId,
        generation: 0,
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
      await agentStore.completeTurn(trx, locked, turnId, reply.id);
    });

    expect((await fail(conv, executionKey, "internal"))._unsafeUnwrap()).toEqual({
      kind: "settled",
      turnId,
      status: "completed",
    });
    expect(await cooldown(conv)).toBeNull();
    expect(await owed()).toEqual([]);
  });

  it("returns settled for a turn another write failed, and its own verdict to this write's retry with another kind", async () => {
    const conv = await seedConversation(tx);
    const { executionKey, turnId } = await openTurn(conv);
    const first = (await fail(conv, executionKey, "internal"))._unsafeUnwrap();
    assertKind(first, "armed");

    expect(
      (await fail(conv, executionKey, "terminated", `failed:${executionKey}`))._unsafeUnwrap(),
    ).toEqual({ kind: "settled", turnId, status: "failed" });
    expect((await fail(conv, executionKey, "terminated"))._unsafeUnwrap()).toEqual(first);
    expect((await cooldown(conv))?.consecutiveFailures).toBe(1);
  });

  it("returns superseded for a late attempt of a write a later write replaced", async () => {
    const conv = await seedConversation(tx);
    const first = await openTurn(conv);
    assertKind((await fail(conv, first.executionKey, "internal"))._unsafeUnwrap(), "armed");
    await lapse(conv);
    const second = await openTurn(conv);
    assertKind((await fail(conv, second.executionKey, "internal"))._unsafeUnwrap(), "armed");
    const before = await cooldown(conv);

    expect((await fail(conv, first.executionKey, "internal"))._unsafeUnwrap()).toEqual({
      kind: "superseded",
    });
    expect(await cooldown(conv)).toEqual(before);
  });

  it("returns conversation_not_found as a value", async () => {
    const outcome = await failTurn(deps(), {
      conversationId: randomUUID(),
      executionKey: "handle-message:x",
      kind: "internal",
      writeKey: "turn-failed:handle-message:x",
    });

    expect(outcome._unsafeUnwrapErr()).toEqual({ kind: "conversation_not_found" });
  });

  it("bounds the transaction before the conversation write, and stamps the epoch with the database's clock", async () => {
    const dbNow = new Date("2020-01-01T00:00:00.000Z");
    const turnStore = mock<FailTurnDeps["turnStore"]>();
    turnStore.lockConversationForTurn.mockResolvedValue({
      conversationId: "conv-1",
      cooldownState: null,
      now: dbNow,
    });
    const open = {
      id: "turn-1",
      executionKey: "handle-message:x",
      conversationId: "conv-1",
      batchSource: "user" as const,
      inboundIds: ["inbound-1"],
      deferredIds: [],
      settlementWake: "none" as const,
      probedCooldownEpoch: null,
      userMessageId: null,
      pauses: 0,
      interruptWakeId: null,
      createdAt: dbNow,
    };
    turnStore.findTurnByExecutionKey.mockResolvedValue({ ...open, status: "open" });
    turnStore.failTurn.mockResolvedValue({
      kind: "transitioned",
      turn: { ...open, status: "failed", failureKind: "internal" },
    });
    turnStore.closeFailedTurnRows.mockResolvedValue({
      kind: "closed",
      iterations: 0,
      toolCalls: 0,
    });
    const conversationStore = mock<FailTurnDeps["conversationStore"]>();
    const owedEventsStore = mock<FailTurnDeps["owedEvents"]>();
    owedEventsStore.record.mockResolvedValue([]);
    const wakeRelay = mock<FailTurnDeps["relay"]>();

    const verdict = (
      await failTurn(
        {
          runInTx: fakeRunInTx,
          turnStore,
          conversationStore,
          owedEvents: owedEventsStore,
          stageRuns: mock<FailTurnDeps["stageRuns"]>(),
          relay: wakeRelay,
        },
        {
          conversationId: "conv-1",
          executionKey: "handle-message:x",
          kind: "internal",
          writeKey: "turn-failed:handle-message:x",
        },
      )
    )._unsafeUnwrap();

    assertKind(verdict, "armed");
    expect(verdict.lastErroredAt).toBe(dbNow.toISOString());
    const bounded = expectDefined(turnStore.boundExitWrite.mock.invocationCallOrder[0], "bound");
    const locked = expectDefined(
      turnStore.lockConversationForTurn.mock.invocationCallOrder[0],
      "lock",
    );
    expect(bounded).toBeLessThan(locked);
    expect(wakeRelay.wake).toHaveBeenCalledOnce();
  });
});
