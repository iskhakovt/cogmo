import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { admitScheduledTurn } from "../../test/turn-preparation.js";
import { DrizzleAgentStore } from "../store/index.js";
import { turns } from "../store/schema.js";
import { type PauseTurnDeps, pauseTurn } from "./pause-turn.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const PAUSED_NOTICE = "I can't reach the model right now; I'll answer when it's back.";

function deps() {
  const deliveryRouter = mockDeliveryRouter();
  const d: PauseTurnDeps = { runInTx: tx, agentStore: store, deliveryRouter };
  return { ...d, notified: vi.mocked(deliveryRouter.notifyConversation) };
}

async function openTurn() {
  const { conversationId } = await seedConversation(tx);
  const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
  return { conversationId, turnId };
}

async function row(turnId: string) {
  const [found] = await db
    .select({ status: turns.status, pauseReason: turns.pauseReason, pauses: turns.pauses })
    .from(turns)
    .where(eq(turns.id, turnId));
  return expectDefined(found, "the turn row");
}

async function resume(conversationId: string, turnId: string, generation: number): Promise<void> {
  await tx(async (trx) => {
    const locked = expectDefined(await store.lockConversationForTurn(trx, conversationId), "lock");
    const resumed = await store.resumeTurn(trx, locked, turnId, generation);
    expect(resumed.kind).toBe("resumed");
  });
}

describe("pauseTurn", () => {
  it("pauses an open turn at generation 1 and sends the pause notice after the commit", async () => {
    const { conversationId, turnId } = await openTurn();
    const d = deps();
    // The notice reads the row in a transaction of its own: what it sees is committed.
    const seen: unknown[] = [];
    d.notified.mockImplementation(async () => {
      seen.push(await row(turnId));
    });

    const verdict = await pauseTurn(d, {
      conversationId,
      turnId,
      reason: "billing",
      generation: 1,
    });

    expect(verdict).toEqual({ kind: "paused", generation: 1 });
    expect(await row(turnId)).toEqual({ status: "paused", pauseReason: "billing", pauses: 1 });
    expect(d.notified).toHaveBeenCalledExactlyOnceWith(conversationId, PAUSED_NOTICE);
    expect(seen).toEqual([{ status: "paused", pauseReason: "billing", pauses: 1 }]);
  });

  it("returns a replay at generation 1 paused, sending the notice again", async () => {
    const { conversationId, turnId } = await openTurn();
    const args = { conversationId, turnId, reason: "auth", generation: 1 } as const;
    await pauseTurn(deps(), args);
    const d = deps();

    expect(await pauseTurn(d, args)).toEqual({ kind: "paused", generation: 1 });
    expect(await row(turnId)).toEqual({ status: "paused", pauseReason: "auth", pauses: 1 });
    expect(d.notified).toHaveBeenCalledExactlyOnceWith(conversationId, PAUSED_NOTICE);
  });

  it("pauses at a later generation, and its replay, with no notice", async () => {
    const { conversationId, turnId } = await openTurn();
    await pauseTurn(deps(), { conversationId, turnId, reason: "auth", generation: 1 });
    await resume(conversationId, turnId, 1);
    const args = { conversationId, turnId, reason: "timed_out", generation: 2 } as const;
    const d = deps();

    expect(await pauseTurn(d, args)).toEqual({ kind: "paused", generation: 2 });
    expect(await pauseTurn(d, args)).toEqual({ kind: "paused", generation: 2 });
    expect(await row(turnId)).toEqual({ status: "paused", pauseReason: "timed_out", pauses: 2 });
    expect(d.notified).not.toHaveBeenCalled();
  });

  it("is stale, with no write and no notice, for a turn resumed or paused past the generation", async () => {
    const { conversationId, turnId } = await openTurn();
    await pauseTurn(deps(), { conversationId, turnId, reason: "auth", generation: 1 });
    await resume(conversationId, turnId, 1);
    const d = deps();
    const late = { conversationId, turnId, reason: "auth", generation: 1 } as const;

    expect(await pauseTurn(d, late)).toEqual({ kind: "stale", status: "open", generation: 1 });
    await pauseTurn(d, { ...late, reason: "provider_unavailable", generation: 2 });
    expect(await pauseTurn(d, late)).toEqual({ kind: "stale", status: "paused", generation: 2 });
    expect(await pauseTurn(d, { ...late, generation: 3 })).toEqual({
      kind: "stale",
      status: "paused",
      generation: 2,
    });
    expect(await row(turnId)).toEqual({
      status: "paused",
      pauseReason: "provider_unavailable",
      pauses: 2,
    });
    expect(d.notified).not.toHaveBeenCalled();
  });

  it("is stale for a turn that skips a generation or has failed", async () => {
    const { conversationId, turnId } = await openTurn();
    const d = deps();

    expect(await pauseTurn(d, { conversationId, turnId, reason: "auth", generation: 2 })).toEqual({
      kind: "stale",
      status: "open",
      generation: 0,
    });
    await tx(async (trx) => {
      const turn = expectDefined(await store.getTurn(trx, turnId), "turn");
      const locked = expectDefined(
        await store.lockConversationForTurn(trx, conversationId),
        "lock",
      );
      await store.failTurn(trx, locked, turn.executionKey, "internal");
    });
    expect(await pauseTurn(d, { conversationId, turnId, reason: "auth", generation: 1 })).toEqual({
      kind: "stale",
      status: "failed",
      generation: 0,
    });
    expect(d.notified).not.toHaveBeenCalled();
  });

  it("keeps the pause when the notice fails", async () => {
    const { conversationId, turnId } = await openTurn();
    const d = deps();
    d.notified.mockRejectedValue(new Error("adapter unreachable"));

    const verdict = await pauseTurn(d, { conversationId, turnId, reason: "auth", generation: 1 });

    expect(verdict).toEqual({ kind: "paused", generation: 1 });
    expect(d.notified).toHaveBeenCalledOnce();
    expect((await row(turnId)).status).toBe("paused");
  });

  it("throws for a turn or a conversation that doesn't exist", async () => {
    const { conversationId } = await openTurn();
    const args = { reason: "auth", generation: 1 } as const;

    await expect(
      pauseTurn(deps(), { ...args, conversationId, turnId: crypto.randomUUID() }),
    ).rejects.toThrow("no turn");
    await expect(
      pauseTurn(deps(), {
        ...args,
        conversationId: crypto.randomUUID(),
        turnId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("no conversation");
  });
});
