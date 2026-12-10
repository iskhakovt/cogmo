import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, turns } from "../store/schema.js";
import { admitWake } from "./admit-wake.js";
import { type FailTurnDeps, failTurn } from "./fail-turn.js";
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

async function scheduledInbound(conv: Seeded): Promise<string> {
  const [row] = await db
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
  return expectDefined(row, "inbound row").id;
}

async function wake(conv: Seeded, runId: string) {
  return (
    await admitWake(
      { runInTx: tx, turnStore: agentStore },
      {
        conversationId: conv.conversationId,
        executionKey: `inngest:${runId}`,
        wake: { origin: "window", triggerInboundId: null },
      },
    )
  )._unsafeUnwrap();
}

/** A report's keyed write, under `writeKey`. */
function failUnder(conv: Seeded, runId: string, writeKey: string) {
  return failTurn(
    { runInTx: tx, turnStore: agentStore, conversationStore: agentStore },
    {
      conversationId: conv.conversationId,
      executionKey: `inngest:${runId}`,
      writeKey,
    },
  );
}

/** A report's keyed write, under its `conversation/errored` id. */
function fail(conv: Seeded, runId: string) {
  return failUnder(conv, runId, `errored-${runId}`);
}

async function cooldown(conv: Seeded) {
  const [row] = await db
    .select({ cooldownState: conversations.cooldownState })
    .from(conversations)
    .where(eq(conversations.id, conv.conversationId));
  return row?.cooldownState ?? null;
}

describe("failTurn", () => {
  it("fails the open turn, returns its rows and its deferred rows to pending, and arms the cooldown", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    assertKind(await wake(conv, "run-1"), "admitted");
    const deferred = await scheduledInbound(conv);
    assertKind(await wake(conv, "run-2"), "deferred");

    const outcome = (await fail(conv, "run-1"))._unsafeUnwrap();

    assertKind(outcome, "armed");
    expect(outcome.failedTurn).toBe(true);
    expect(outcome.state).toMatchObject({
      cooldownSeconds: 60,
      consecutiveFailures: 1,
      writeKey: "errored-run-1",
    });
    expect(await cooldown(conv)).toEqual(outcome.state);
    const [turn] = await db.select().from(turns);
    // An internal Fail owes no settlement wake: the lapse admits the rows.
    expect(turn).toMatchObject({
      status: "failed",
      failureKind: "internal",
      settlementWake: "none",
    });
    const rows = await db.select().from(inboundMessages);
    expect(rows.map((r) => [r.id, r.batchStatus]).sort()).toEqual(
      [
        [row, "pending"],
        [deferred, "pending"],
      ].sort(),
    );
  });

  it("arms the cooldown for a run that admitted no turn", async () => {
    const conv = await seedConversation(tx);

    const outcome = (await fail(conv, "run-1"))._unsafeUnwrap();

    assertKind(outcome, "armed");
    expect(outcome.failedTurn).toBe(false);
    expect(await cooldown(conv)).toEqual(outcome.state);
  });

  it("arms nothing for a turn whose reply committed", async () => {
    const conv = await seedConversation(tx);
    const row = await scheduledInbound(conv);
    const admitted = await wake(conv, "run-1");
    assertKind(admitted, "admitted");
    await recordTurnUserMessage(
      { runInTx: tx, turnStore: agentStore, transcriptStore: agentStore },
      {
        conversationId: conv.conversationId,
        turnId: admitted.turn.id,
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
      await agentStore.completeTurn(trx, locked, admitted.turn.id, reply.id);
    });

    const outcome = (await fail(conv, "run-1"))._unsafeUnwrap();

    expect(outcome).toEqual({ kind: "settled", status: "completed" });
    expect(await cooldown(conv)).toBeNull();
    const [inbound] = await db.select().from(inboundMessages);
    expect(inbound?.batchStatus).toBe("answered");
  });

  it("a write retried after its commit returns the recorded epoch for a run with no turn, and advances nothing", async () => {
    const conv = await seedConversation(tx);
    const first = (await fail(conv, "run-1"))._unsafeUnwrap();
    assertKind(first, "armed");

    const retried = (await fail(conv, "run-1"))._unsafeUnwrap();

    expect(retried).toEqual(first);
    expect(await cooldown(conv)).toEqual(first.state);
    expect(first.state.consecutiveFailures).toBe(1);
  });

  it("a write retried after its commit returns the recorded epoch for the turn it failed", async () => {
    const conv = await seedConversation(tx);
    await scheduledInbound(conv);
    await wake(conv, "run-1");
    const first = (await fail(conv, "run-1"))._unsafeUnwrap();
    assertKind(first, "armed");

    const retried = (await fail(conv, "run-1"))._unsafeUnwrap();

    expect(retried).toEqual(first);
    expect(await cooldown(conv)).toEqual(first.state);
  });

  it("a later failure of the conversation advances the cooldown past a recorded write", async () => {
    const conv = await seedConversation(tx);
    const first = (await fail(conv, "run-1"))._unsafeUnwrap();
    assertKind(first, "armed");

    const second = (await fail(conv, "run-2"))._unsafeUnwrap();

    assertKind(second, "armed");
    expect(second.state).toMatchObject({
      consecutiveFailures: 2,
      writeKey: "errored-run-2",
      priorWriteKeys: ["errored-run-1"],
    });
  });

  it("stamps the epoch with the database's clock, not the process's", async () => {
    // The conversation write returns the transaction's `now()`, here a time
    // the process clock is years past.
    const dbNow = new Date("2020-01-01T00:00:00.000Z");
    const turnStore = mock<FailTurnDeps["turnStore"]>();
    turnStore.lockConversationForTurn.mockResolvedValue({
      conversationId: "conv-1",
      cooldownState: null,
      now: dbNow,
    });
    turnStore.failTurn.mockResolvedValue({ kind: "not_found" });
    const conversationStore = mock<FailTurnDeps["conversationStore"]>();

    const outcome = await failTurn(
      { runInTx: fakeRunInTx, turnStore, conversationStore },
      {
        conversationId: "conv-1",
        executionKey: "inngest:run-1",
        writeKey: "errored-run-1",
      },
    );

    const armed = outcome._unsafeUnwrap();
    assertKind(armed, "armed");
    expect(armed.state.lastErroredAt).toBe(dbNow.toISOString());
    expect(conversationStore.writeCooldownState).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
      armed.state,
    );
  });

  it("arms nothing on a Fail of an already failed turn under another key", async () => {
    const conv = await seedConversation(tx);
    await scheduledInbound(conv);
    await wake(conv, "run-1");
    const first = (await fail(conv, "run-1"))._unsafeUnwrap();
    assertKind(first, "armed");

    const second = (await failUnder(conv, "run-1", "another-report"))._unsafeUnwrap();

    expect(second).toEqual({ kind: "settled", status: "failed" });
    expect((await cooldown(conv))?.consecutiveFailures).toBe(1);
  });

  it("is an error for an unknown conversation", async () => {
    const outcome = await failTurn(
      { runInTx: tx, turnStore: agentStore, conversationStore: agentStore },
      {
        conversationId: crypto.randomUUID(),
        executionKey: "inngest:run-1",
        writeKey: "errored-run-1",
      },
    );

    expect(outcome._unsafeUnwrapErr()).toEqual({ kind: "conversation_not_found" });
  });

  it("writes nothing for a late attempt of a write a later report's write replaced", async () => {
    // A timed-out attempt that ran on after its retry completed and the next
    // report wrote: with no turn to read, only the blob knows it was applied.
    const conv = await seedConversation(tx);
    assertKind((await fail(conv, "run-1"))._unsafeUnwrap(), "armed");
    const later = (await fail(conv, "run-2"))._unsafeUnwrap();
    assertKind(later, "armed");

    expect((await fail(conv, "run-1"))._unsafeUnwrap()).toEqual({ kind: "superseded" });
    expect(await cooldown(conv)).toEqual(later.state);
  });

  it("keeps the newest superseded keys up to the cap, evicting the oldest", async () => {
    const conv = await seedConversation(tx);
    for (const run of ["run-1", "run-2", "run-3", "run-4", "run-5"]) {
      assertKind((await fail(conv, run))._unsafeUnwrap(), "armed");
    }

    expect(await cooldown(conv)).toMatchObject({
      writeKey: "errored-run-5",
      priorWriteKeys: ["errored-run-4", "errored-run-3", "errored-run-2"],
    });
    expect((await fail(conv, "run-2"))._unsafeUnwrap()).toEqual({ kind: "superseded" });
    // Past the cap, a late attempt arms again: the residual.
    const evicted = (await fail(conv, "run-1"))._unsafeUnwrap();
    assertKind(evicted, "armed");
    expect(evicted.state.consecutiveFailures).toBe(6);
  });
});
