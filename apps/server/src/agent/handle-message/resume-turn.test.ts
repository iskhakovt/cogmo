import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { admitScheduledTurn, admitUserTurn } from "../../test/turn-preparation.js";
import { DrizzleAgentStore } from "../store/index.js";
import { turns } from "../store/schema.js";
import { type ResumeTurnDeps, resumeTurn } from "./resume-turn.js";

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

function deps(): ResumeTurnDeps {
  return { runInTx: tx, agentStore: store };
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

async function pause(conversationId: string, turnId: string, generation: number): Promise<void> {
  await tx(async (trx) => {
    const locked = expectDefined(await store.lockConversationForTurn(trx, conversationId), "lock");
    const paused = await store.pauseTurn(trx, locked, turnId, { reason: "auth", generation });
    expect(paused.kind).toBe("paused");
  });
}

describe("resumeTurn", () => {
  it("opens a turn paused at the generation, clearing its reason", async () => {
    const { conversationId, turnId } = await openTurn();
    await pause(conversationId, turnId, 1);

    expect(await resumeTurn(deps(), { conversationId, turnId, generation: 1 })).toEqual({
      kind: "resumed",
    });
    expect(await row(turnId)).toEqual({ status: "open", pauseReason: null, pauses: 1 });
  });

  it("returns a replay that finds the turn open at the generation resumed", async () => {
    const { conversationId, turnId } = await openTurn();
    await pause(conversationId, turnId, 1);
    await resumeTurn(deps(), { conversationId, turnId, generation: 1 });

    expect(await resumeTurn(deps(), { conversationId, turnId, generation: 1 })).toEqual({
      kind: "resumed",
    });
    expect(await row(turnId)).toEqual({ status: "open", pauseReason: null, pauses: 1 });
  });

  it("is stale, writing nothing, for a turn paused at another generation", async () => {
    const { conversationId, turnId } = await openTurn();
    await pause(conversationId, turnId, 1);
    await resumeTurn(deps(), { conversationId, turnId, generation: 1 });
    await pause(conversationId, turnId, 2);

    expect(await resumeTurn(deps(), { conversationId, turnId, generation: 1 })).toEqual({
      kind: "stale",
      status: "paused",
      generation: 2,
    });
    expect(await resumeTurn(deps(), { conversationId, turnId, generation: 3 })).toEqual({
      kind: "stale",
      status: "paused",
      generation: 2,
    });
    expect(await row(turnId)).toEqual({ status: "paused", pauseReason: "auth", pauses: 2 });
  });

  it("is stale for a turn never paused at the generation, or failed from its pause", async () => {
    const { conversationId, turnId } = await openTurn();

    expect(await resumeTurn(deps(), { conversationId, turnId, generation: 1 })).toEqual({
      kind: "stale",
      status: "open",
      generation: 0,
    });
    await pause(conversationId, turnId, 1);
    await tx(async (trx) => {
      const turn = expectDefined(await store.getTurn(trx, turnId), "turn");
      const locked = expectDefined(
        await store.lockConversationForTurn(trx, conversationId),
        "lock",
      );
      await store.failTurn(trx, locked, turn.executionKey, "auth");
    });
    expect(await resumeTurn(deps(), { conversationId, turnId, generation: 1 })).toEqual({
      kind: "stale",
      status: "failed",
      generation: 1,
    });
    expect((await row(turnId)).status).toBe("failed");
  });

  it("refuses a paused turn carrying an interrupt request, writing nothing", async () => {
    const { conversationId } = await seedConversation(tx);
    const { turnId } = await admitUserTurn(db, tx, conversationId, "question");
    await pause(conversationId, turnId, 1);
    await tx(async (trx) => {
      const locked = expectDefined(
        await store.lockConversationForTurn(trx, conversationId),
        "lock",
      );
      await store.requestInterrupt(trx, locked, turnId, "inbound-ready-1");
    });

    expect(await resumeTurn(deps(), { conversationId, turnId, generation: 1 })).toEqual({
      kind: "interrupt_requested",
    });
    expect(await row(turnId)).toEqual({ status: "paused", pauseReason: "auth", pauses: 1 });
  });

  it("throws for a turn or a conversation that doesn't exist", async () => {
    const { conversationId } = await openTurn();

    await expect(
      resumeTurn(deps(), { conversationId, turnId: crypto.randomUUID(), generation: 1 }),
    ).rejects.toThrow("no turn");
    await expect(
      resumeTurn(deps(), {
        conversationId: crypto.randomUUID(),
        turnId: crypto.randomUUID(),
        generation: 1,
      }),
    ).rejects.toThrow("no conversation");
  });
});
