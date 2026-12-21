import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { admitScheduledTurn } from "../../test/turn-preparation.js";
import { buildInCooldownReply } from "../cooldown.js";
import { DrizzleAgentStore } from "../store/index.js";
import { conversations, type TurnFailureKindValue } from "../store/schema.js";
import { type NotifyTurnDeps, notifyInCooldown, notifyTurnFailure } from "./notify-turn.js";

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

const FAILURE_NOTICE =
  "I hit an error processing your last message and won't keep retrying. Please try again.";

function deps() {
  const deliveryRouter = mockDeliveryRouter();
  const d: NotifyTurnDeps = { runInTx: tx, agentStore: store, deliveryRouter };
  return { ...d, notified: vi.mocked(deliveryRouter.notifyConversation) };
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

describe("notifyInCooldown", () => {
  it("sends the in-cooldown notice built from the cooldown as it stands", async () => {
    const { conversationId } = await seedConversation(tx);
    const cooldown = await armCooldown(conversationId, 10, 600);
    const d = deps();

    await notifyInCooldown(d, { conversationId, lastErroredAt: cooldown.lastErroredAt });

    const [sentTo, text] = expectDefined(d.notified.mock.calls[0], "notice");
    expect(sentTo).toBe(conversationId);
    // The remaining time is the same at minute granularity, whichever clock built it.
    expect(text).toBe(buildInCooldownReply(cooldown, new Date()));
  });

  it("sends nothing once the cooldown has lapsed", async () => {
    const { conversationId } = await seedConversation(tx);
    const lapsed = await armCooldown(conversationId, 700, 600);
    const d = deps();

    await notifyInCooldown(d, { conversationId, lastErroredAt: lapsed.lastErroredAt });

    expect(d.notified).not.toHaveBeenCalled();
  });

  it("sends nothing for a cooldown re-armed since admission", async () => {
    const { conversationId } = await seedConversation(tx);
    const admitted = await armCooldown(conversationId, 30, 600);
    await armCooldown(conversationId, 5, 1200);
    const d = deps();

    await notifyInCooldown(d, { conversationId, lastErroredAt: admitted.lastErroredAt });

    expect(d.notified).not.toHaveBeenCalled();
  });

  it("sends nothing to a conversation with no cooldown, or none at all", async () => {
    const { conversationId } = await seedConversation(tx);
    const d = deps();
    const lastErroredAt = new Date().toISOString();

    await notifyInCooldown(d, { conversationId, lastErroredAt });
    await notifyInCooldown(d, { conversationId: crypto.randomUUID(), lastErroredAt });

    expect(d.notified).not.toHaveBeenCalled();
  });
});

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
  ] as const)("sends the failure notice for a turn failed %s", async (kind) => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await failedTurn(conversationId, kind);
    const d = deps();

    await notifyTurnFailure(d, { conversationId, turnId });

    expect(d.notified).toHaveBeenCalledExactlyOnceWith(conversationId, FAILURE_NOTICE);
  });

  it("sends the failure notice where no turn was admitted", async () => {
    const { conversationId } = await seedConversation(tx);
    const d = deps();

    await notifyTurnFailure(d, { conversationId, turnId: null });

    expect(d.notified).toHaveBeenCalledExactlyOnceWith(conversationId, FAILURE_NOTICE);
  });

  it.each(["abandoned", "rows_deleted"] as const)(
    "sends nothing for a turn failed %s",
    async (kind) => {
      const { conversationId } = await seedConversation(tx);
      const turnId = await failedTurn(conversationId, kind);
      const d = deps();

      await notifyTurnFailure(d, { conversationId, turnId });

      expect(d.notified).not.toHaveBeenCalled();
    },
  );

  it("sends nothing for a turn still open", async () => {
    const { conversationId } = await seedConversation(tx);
    const turnId = await admitScheduledTurn(db, tx, conversationId, "question");
    const d = deps();

    await notifyTurnFailure(d, { conversationId, turnId });

    expect(d.notified).not.toHaveBeenCalled();
  });

  it("throws for a turn that doesn't exist", async () => {
    const { conversationId } = await seedConversation(tx);

    await expect(
      notifyTurnFailure(deps(), { conversationId, turnId: crypto.randomUUID() }),
    ).rejects.toThrow("no turn");
  });
});
