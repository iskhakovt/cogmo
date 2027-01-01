import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { admitScheduledTurn, makePipelineTurn } from "../../test/turn-preparation.js";
import { buildInCooldownReply } from "../cooldown.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, type TurnFailureKindValue } from "../store/schema.js";
import {
  type NotifyTurnDeps,
  notifyInCooldown,
  notifyPaused,
  notifyTurnFailure,
} from "./notify-turn.js";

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

const KEY = "notice-key";
const NOTICE = { kind: "turn", key: KEY };
const FAILURE_NOTICE =
  "I hit an error processing your last message and won't keep retrying. Please try again.";
const PAUSED_NOTICE = "I can't reach the model right now; I'll answer when it's back.";

function deps() {
  const deliveryRouter = mockDeliveryRouter();
  const d: NotifyTurnDeps = { runInTx: tx, agentStore: store, deliveryRouter };
  return {
    ...d,
    notified: vi.mocked(deliveryRouter.notifyConversation),
    turnNotified: vi.mocked(deliveryRouter.notifyTurn),
  };
}

/** Arm the conversation's cooldown, errored `agoSeconds` ago for `cooldownSeconds`. */
async function armCooldown(conversationId: string, agoSeconds: number, cooldownSeconds: number) {
  const cooldownState = {
    lastErroredAt: new Date(Date.now() - agoSeconds * 1000).toISOString(),
    cooldownSeconds,
    consecutiveFailures: 1,
  };
  await db.update(conversations).set({ cooldownState }).where(eq(conversations.id, conversationId));
  return cooldownState;
}

async function failedTurn(conversationId: string, kind: TurnFailureKindValue): Promise<string> {
  const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
  await tx(async (trx) => {
    const turn = expectDefined(await store.getTurn(trx, turnId), "turn");
    const locked = expectDefined(await store.lockConversationForTurn(trx, conversationId), "lock");
    await store.failTurn(trx, locked, turn.executionKey, kind);
  });
  return turnId;
}

/** Pause the turn at `generation`, from `open` at `generation - 1`. */
async function pause(conversationId: string, turnId: string, generation: number): Promise<void> {
  await tx(async (trx) => {
    const locked = expectDefined(await store.lockConversationForTurn(trx, conversationId), "lock");
    const paused = await store.pauseTurn(trx, locked, turnId, { reason: "auth", generation });
    expect(paused.kind).toBe("paused");
  });
}

async function resume(conversationId: string, turnId: string, generation: number): Promise<void> {
  await tx(async (trx) => {
    const locked = expectDefined(await store.lockConversationForTurn(trx, conversationId), "lock");
    const resumed = await store.resumeTurn(trx, locked, turnId, generation);
    expect(resumed.kind).toBe("resumed");
  });
}

describe("notifyInCooldown", () => {
  it("sends the in-cooldown notice built from the cooldown as it stands", async () => {
    const { conversationId } = await seedConversation(tx);
    const cooldown = await armCooldown(conversationId, 10, 600);
    const d = deps();

    await notifyInCooldown(d, { conversationId, lastErroredAt: cooldown.lastErroredAt }, KEY);

    const [, sentTo, text] = expectDefined(d.notified.mock.calls[0], "notice");
    expect(sentTo).toBe(conversationId);
    // The remaining time is the same at minute granularity, whichever clock built it.
    expect(text).toBe(buildInCooldownReply(cooldown, new Date()));
  });

  it("sends nothing once the cooldown has lapsed", async () => {
    const { conversationId } = await seedConversation(tx);
    const lapsed = await armCooldown(conversationId, 700, 600);
    const d = deps();

    await notifyInCooldown(d, { conversationId, lastErroredAt: lapsed.lastErroredAt }, KEY);

    expect(d.notified).not.toHaveBeenCalled();
  });

  it("sends nothing for a cooldown re-armed since admission", async () => {
    const { conversationId } = await seedConversation(tx);
    const admitted = await armCooldown(conversationId, 30, 600);
    await armCooldown(conversationId, 5, 1200);
    const d = deps();

    await notifyInCooldown(d, { conversationId, lastErroredAt: admitted.lastErroredAt }, KEY);

    expect(d.notified).not.toHaveBeenCalled();
  });

  it("sends nothing to a conversation with no cooldown, or none at all", async () => {
    const { conversationId } = await seedConversation(tx);
    const d = deps();
    const lastErroredAt = new Date().toISOString();

    await notifyInCooldown(d, { conversationId, lastErroredAt }, KEY);
    await notifyInCooldown(d, { conversationId: crypto.randomUUID(), lastErroredAt }, KEY);

    expect(d.notified).not.toHaveBeenCalled();
  });
});

/** The inbounds the turn answers, one at least. */
async function inboundIdsOf(turnId: string): Promise<ReadonlyArray<string>> {
  const { inboundIds } = expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
  expect(inboundIds).not.toEqual([]);
  return inboundIds;
}

describe("notifyTurnFailure", () => {
  it.each([
    "internal",
    "bad_request",
    "auth",
    "billing",
    "provider_unavailable",
    "timed_out",
    "cancelled",
    "terminated",
    "operator",
  ] as const)("sends the failure notice for a turn failed %s", async (kind) => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await failedTurn(conversationId, kind);
    const d = deps();

    await notifyTurnFailure(d, { conversationId, turnId }, KEY);

    expect(d.turnNotified).toHaveBeenCalledExactlyOnceWith(
      NOTICE,
      { conversationId, inboundIds: await inboundIdsOf(turnId) },
      FAILURE_NOTICE,
    );
  });

  it("sends the failure notice where no turn was admitted", async () => {
    const { conversationId } = await seedConversation(tx);
    const d = deps();

    await notifyTurnFailure(d, { conversationId, turnId: null }, KEY);

    expect(d.turnNotified).toHaveBeenCalledExactlyOnceWith(
      NOTICE,
      { conversationId, inboundIds: [] },
      FAILURE_NOTICE,
    );
  });

  it.each(["abandoned", "rows_deleted"] as const)(
    "sends nothing for a turn failed %s",
    async (kind) => {
      const { conversationId } = await seedConversation(tx);
      const turnId = await failedTurn(conversationId, kind);
      const d = deps();

      await notifyTurnFailure(d, { conversationId, turnId }, KEY);

      expect(d.turnNotified).not.toHaveBeenCalled();
    },
  );

  it("sends nothing for a failed pipeline turn", async () => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await failedTurn(conversationId, "internal");
    await makePipelineTurn(db, turnId);
    const d = deps();

    await notifyTurnFailure(d, { conversationId, turnId }, KEY);

    expect(d.turnNotified).not.toHaveBeenCalled();
  });

  it("sends nothing for a turn still open", async () => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
    const d = deps();

    await notifyTurnFailure(d, { conversationId, turnId }, KEY);

    expect(d.turnNotified).not.toHaveBeenCalled();
  });

  it("throws for a turn that doesn't exist", async () => {
    const { conversationId } = await seedConversation(tx);

    await expect(
      notifyTurnFailure(deps(), { conversationId, turnId: crypto.randomUUID() }, KEY),
    ).rejects.toThrow("no turn");
  });
});

describe("notifyPaused", () => {
  it("sends the pause notice for a turn paused at the generation", async () => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
    await pause(conversationId, turnId, 1);
    const d = deps();

    await notifyPaused(d, { conversationId, turnId, generation: 1 }, KEY);

    expect(d.turnNotified).toHaveBeenCalledExactlyOnceWith(
      NOTICE,
      { conversationId, inboundIds: await inboundIdsOf(turnId) },
      PAUSED_NOTICE,
    );
  });

  it("follows the chat of a message deferred to the paused turn too", async () => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
    const deferred = crypto.randomUUID();
    await pause(conversationId, turnId, 1);
    await tx(async (trx) => {
      const locked = expectDefined(
        await store.lockConversationForTurn(trx, conversationId),
        "lock",
      );
      await store.deferToTurn(trx, locked, turnId, [deferred]);
    });
    const d = deps();

    await notifyPaused(d, { conversationId, turnId, generation: 1 }, KEY);

    expect(d.turnNotified).toHaveBeenCalledExactlyOnceWith(
      NOTICE,
      { conversationId, inboundIds: [...(await inboundIdsOf(turnId)), deferred] },
      PAUSED_NOTICE,
    );
  });

  it("sends nothing once the turn has resumed", async () => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
    await pause(conversationId, turnId, 1);
    await resume(conversationId, turnId, 1);
    const d = deps();

    await notifyPaused(d, { conversationId, turnId, generation: 1 }, KEY);

    expect(d.turnNotified).not.toHaveBeenCalled();
  });

  it("sends nothing for a turn paused at another generation", async () => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
    await pause(conversationId, turnId, 1);
    await resume(conversationId, turnId, 1);
    await pause(conversationId, turnId, 2);
    const d = deps();

    await notifyPaused(d, { conversationId, turnId, generation: 1 }, KEY);
    await notifyPaused(d, { conversationId, turnId, generation: 3 }, KEY);

    expect(d.turnNotified).not.toHaveBeenCalled();
  });

  it("sends nothing for a turn failed from its pause, or one that doesn't exist", async () => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
    await pause(conversationId, turnId, 1);
    await tx(async (trx) => {
      const turn = expectDefined(await store.getTurn(trx, turnId), "turn");
      const locked = expectDefined(
        await store.lockConversationForTurn(trx, conversationId),
        "lock",
      );
      await store.failTurn(trx, locked, turn.executionKey, "auth");
    });
    const d = deps();

    await notifyPaused(d, { conversationId, turnId, generation: 1 }, KEY);
    await notifyPaused(d, { conversationId, turnId: crypto.randomUUID(), generation: 1 }, KEY);

    expect(d.turnNotified).not.toHaveBeenCalled();
  });
});
