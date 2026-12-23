import { eq } from "drizzle-orm";
import type { Bot } from "grammy";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  mockAttachmentStore,
  mockDeliveryRouter,
  mockStreamingAdapter,
} from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { admitScheduledTurn } from "../../test/turn-preparation.js";
import { TelegramStreamHandle } from "../../transport/adapters/telegram/stream-handle.js";
import { createFencedStreams } from "../../transport/fenced-streams.js";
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

/** The use case's deps, with the router's sends exposed: the notice is the workflow's. */
function deps() {
  const deliveryRouter = mockDeliveryRouter();
  const d: PauseTurnDeps = { runInTx: tx, agentStore: store, deliveryRouter };
  return {
    ...d,
    notified: vi.mocked(deliveryRouter.notifyConversation),
    quieted: vi.mocked(deliveryRouter.quietStream),
  };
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
  it("pauses an open turn at generation 1", async () => {
    const { conversationId, turnId } = await openTurn();
    const d = deps();

    const verdict = await pauseTurn(d, {
      conversationId,
      turnId,
      reason: "billing",
      generation: 1,
    });

    expect(verdict).toEqual({ kind: "paused", generation: 1 });
    expect(await row(turnId)).toEqual({ status: "paused", pauseReason: "billing", pauses: 1 });
  });

  it("returns a replay at generation 1 paused", async () => {
    const { conversationId, turnId } = await openTurn();
    const args = { conversationId, turnId, reason: "auth", generation: 1 } as const;
    await pauseTurn(deps(), args);
    const d = deps();

    expect(await pauseTurn(d, args)).toEqual({ kind: "paused", generation: 1 });
    expect(await row(turnId)).toEqual({ status: "paused", pauseReason: "auth", pauses: 1 });
  });

  it("pauses at a later generation, and its replay", async () => {
    const { conversationId, turnId } = await openTurn();
    await pauseTurn(deps(), { conversationId, turnId, reason: "auth", generation: 1 });
    await resume(conversationId, turnId, 1);
    const args = { conversationId, turnId, reason: "timed_out", generation: 2 } as const;
    const d = deps();

    expect(await pauseTurn(d, args)).toEqual({ kind: "paused", generation: 2 });
    expect(await pauseTurn(d, args)).toEqual({ kind: "paused", generation: 2 });
    const turn = expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
    expect(d.quieted.mock.calls).toEqual([
      [turn.executionKey, 20],
      [turn.executionKey, 20],
    ]);
    expect(await row(turnId)).toEqual({ status: "paused", pauseReason: "timed_out", pauses: 2 });
  });

  it("is stale, with no write, for a turn resumed or paused past the generation", async () => {
    const { conversationId, turnId } = await openTurn();
    await pauseTurn(deps(), { conversationId, turnId, reason: "auth", generation: 1 });
    await resume(conversationId, turnId, 1);
    const d = deps();
    const late = { conversationId, turnId, reason: "auth", generation: 1 } as const;

    expect(await pauseTurn(d, late)).toEqual({ kind: "stale", status: "open", generation: 1 });
    expect(d.quieted).not.toHaveBeenCalled();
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
  });

  it("returns once the pause commits, sending nothing, while a delivery would never return", async () => {
    const { conversationId, turnId } = await openTurn();
    const d = deps();
    d.notified.mockImplementation(() => new Promise<void>(() => {}));

    const verdict = await Promise.race([
      pauseTurn(d, { conversationId, turnId, reason: "provider_unavailable", generation: 1 }),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 2_000)),
    ]);

    expect(verdict).toEqual({ kind: "paused", generation: 1 });
    expect(d.notified).not.toHaveBeenCalled();
    expect(await row(turnId)).toEqual({
      status: "paused",
      pauseReason: "provider_unavailable",
      pauses: 1,
    });
  });

  it("stops an append-only Telegram stream's typing until the resumed turn streams", async () => {
    const { conversationId, turnId } = await openTurn();
    const turn = expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const api = {
        sendChatAction: vi.fn().mockResolvedValue(true),
        sendMessage: vi.fn().mockResolvedValue({ message_id: 100 }),
      };
      const handle = new TelegramStreamHandle(
        // The handle reads `bot.api` alone.
        { api } as unknown as Bot,
        mockAttachmentStore(),
        42,
        turn.executionKey,
        { chunkChars: 4000, allowEdits: false },
        new Set<string>(),
      );
      const adapter = mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(handle) });
      const streams = createFencedStreams({
        adapters: new Map([["ch-1", { adapter }]]),
        resolveSessions: async () => [
          {
            id: "s1",
            channelId: "ch-1",
            platformAddress: "42",
            conversationId,
            status: "active",
            receive: "routed",
          },
        ],
        callDeadlineMs: 60_000,
      });
      const ctx = {
        conversationId,
        streamKey: turn.executionKey,
        isPrivate: true,
        routing: { kind: "broadcast" },
      } as const;
      const before = expectOk(await streams.prepareIteration(ctx, { iteration: 1, lease: 1 }));
      await before.push({ type: "text_delta", text: "Hel" });
      expect(api.sendChatAction).toHaveBeenCalledTimes(1);

      const d = { runInTx: tx, agentStore: store, deliveryRouter: mockDeliveryRouter(streams) };
      await pauseTurn(d, { conversationId, turnId, reason: "timed_out", generation: 1 });
      await before.push({ type: "text_delta", text: "lo" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.sendChatAction).toHaveBeenCalledTimes(1);

      const resumed = expectOk(await streams.prepareIteration(ctx, { iteration: 1, lease: 11 }));
      expect(api.sendChatAction).toHaveBeenCalledTimes(1);
      await resumed.push({ type: "text_delta", text: "Hello again" });
      expect(api.sendChatAction).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(api.sendChatAction).toHaveBeenCalledTimes(3);

      await streams.closeStream(turn.executionKey, { kind: "finish" });
      expect(api.sendMessage.mock.calls.map(([, sent]) => sent)).toEqual(["Hello again"]);
    } finally {
      vi.useRealTimers();
    }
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
