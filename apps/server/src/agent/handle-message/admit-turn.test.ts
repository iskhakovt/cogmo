import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { turnFixture } from "../../test/factories.js";
import { fakeDurable } from "../../test/fake-durable.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import type { AgentStore, Profile } from "../store/index.js";
import type { CooldownState } from "../store/schema.js";
import type { Wake } from "../turn/admit-wake.js";
import { type AdmitTurnDeps, admitTurn } from "./admit-turn.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

/** The database's clock, as the conversation write returns it. */
const DB_NOW = new Date("2026-06-01T09:00:30.000Z");

interface Setup {
  cooldownState?: CooldownState | null;
  trigger?: { batchStatus: "pending" | "claimed"; source: "user" | "scheduled" };
}

function setup(opts: Setup = {}) {
  const agentStore = mock<AgentStore>();
  agentStore.getConversation.mockResolvedValue({
    id: "conv",
    userId: "user",
    profileId: "profile",
    isPrivate: true,
    cooldownState: opts.cooldownState ?? null,
    voiceMode: null,
  });
  agentStore.getLastAssistantMessage.mockResolvedValue(undefined);
  agentStore.getProfile.mockResolvedValue(
    mock<Profile>({ model: "model-a", summarizationModel: null }),
  );
  agentStore.lockConversationForTurn.mockResolvedValue({
    conversationId: "conv",
    cooldownState: opts.cooldownState ?? null,
    now: DB_NOW,
  });
  agentStore.findTurnByExecutionKey.mockResolvedValue(undefined);
  agentStore.findOpenTurn.mockResolvedValue(undefined);
  agentStore.listPendingInbound.mockResolvedValue([{ id: "in-2", source: "user" }]);
  agentStore.getInboundBatching.mockResolvedValue(
    opts.trigger ?? { batchStatus: "pending", source: "user" },
  );
  agentStore.admitTurn.mockImplementation(async (_tx, _locked, turn) => ({
    ...turnFixture("open", { executionKey: turn.executionKey }),
    inboundIds: turn.inboundIds,
    probedCooldownEpoch: turn.probedCooldownEpoch,
  }));
  agentStore.listInboundRows.mockResolvedValue([{ id: "in-2", content: "hello", source: "user" }]);
  const deliveryRouter = mock<DeliveryRouter>();
  const step = fakeDurable();
  const deps: AdmitTurnDeps = { runInTx: fakeRunInTx, agentStore, deliveryRouter };
  return { step, stepIds: step.stepIds, deps, agentStore, deliveryRouter };
}

const args = (wake: Wake = { origin: "window", triggerInboundId: "in-2" }) => ({
  conversationId: "conv",
  executionKey: "inngest:run-1",
  wake,
  turnLogger: logger,
});

/** A cooldown armed `secondsBefore` the database's clock, for `cooldownSeconds`. */
function cooldown(secondsBefore: number, cooldownSeconds: number): CooldownState {
  return {
    lastErroredAt: new Date(DB_NOW.getTime() - secondsBefore * 1000).toISOString(),
    cooldownSeconds,
    consecutiveFailures: 1,
  };
}

describe("admitTurn", () => {
  it("admits the pending batch with the snapshot, in the admission step", async () => {
    const { step, stepIds, deps, agentStore } = setup();

    const admission = await admitTurn(step, deps, args());

    expect(admission).toMatchObject({
      kind: "admitted",
      snapshot: { profileId: "profile", model: "model-a", summarizationModel: "model-a" },
      turn: { batchSource: "user", probedCooldownEpoch: null },
      inboundMessages: [{ id: "in-2" }],
    });
    expect(agentStore.admitTurn).toHaveBeenCalledWith(
      FAKE_TX,
      expect.objectContaining({ conversationId: "conv" }),
      {
        executionKey: "inngest:run-1",
        batchSource: "user",
        inboundIds: ["in-2"],
        deferredIds: [],
        probedCooldownEpoch: null,
      },
    );
    expect(stepIds()).toEqual([
      "load-conversation",
      "last-assistant",
      "load-turn-snapshot",
      "load-inbound",
    ]);
  });

  it("takes the conversation write before it reads anything the decision uses", async () => {
    const { step, deps, agentStore } = setup();

    await admitTurn(step, deps, args());

    const [lock] = agentStore.lockConversationForTurn.mock.invocationCallOrder;
    const [pending] = agentStore.listPendingInbound.mock.invocationCallOrder;
    const [replay] = agentStore.findTurnByExecutionKey.mock.invocationCallOrder;
    expect(lock).toBeLessThan(replay ?? 0);
    expect(lock).toBeLessThan(pending ?? 0);
  });

  it("returns the memoized admission without deciding again", async () => {
    const { deps, agentStore } = setup();
    const step = fakeDurable({
      memo: {
        "load-conversation": {
          id: "conv",
          userId: "user",
          profileId: "profile",
          isPrivate: true,
          cooldownState: null,
          voiceMode: null,
        },
        "last-assistant": null,
        "load-turn-snapshot": { profileId: "profile", model: "m", summarizationModel: "m" },
        "load-inbound": { kind: "deferred", turnId: "turn-0" },
      },
    });

    expect(await admitTurn(step, deps, args())).toEqual({ kind: "skipped", reason: "deferred" });
    expect(agentStore.lockConversationForTurn).not.toHaveBeenCalled();
  });

  it("reads the cooldown against the database's clock, not the process's", async () => {
    // Armed 30 s before the database's clock for 60 s: open. The process
    // clock, far past the lapse, would let a probe through.
    const { step, deps, agentStore } = setup({ cooldownState: cooldown(30, 60) });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T12:00:00.000Z") });
    try {
      expect(await admitTurn(step, deps, args())).toEqual({ kind: "skipped", reason: "cooldown" });
    } finally {
      vi.useRealTimers();
    }
    expect(agentStore.admitTurn).not.toHaveBeenCalled();
  });

  it("replies with the cooldown notice to a window wake a user row triggered", async () => {
    const { step, stepIds, deps, deliveryRouter } = setup({ cooldownState: cooldown(30, 60) });

    expect(await admitTurn(step, deps, args())).toEqual({ kind: "skipped", reason: "cooldown" });
    expect(deliveryRouter.notifyConversation).toHaveBeenCalledWith(
      "conv",
      expect.stringMatching(/minute|second/),
    );
    expect(stepIds()).toContain("in-cooldown-reply");
  });

  it.each<[string, Wake, Setup["trigger"]]>([
    [
      "a fire's window wake",
      { origin: "window", triggerInboundId: "in-3" },
      { batchStatus: "pending", source: "scheduled" },
    ],
    ["a maxwait wake", { origin: "maxwait", triggerInboundId: "in-2" }, undefined],
    ["a settlement wake", { origin: "settlement", turnId: "turn-0" }, undefined],
  ])("sends no cooldown notice to %s", async (_label, wake, trigger) => {
    const { step, stepIds, deps, agentStore, deliveryRouter } = setup({
      cooldownState: cooldown(30, 60),
      ...(trigger !== undefined && { trigger }),
    });
    agentStore.consumeSettlementWake.mockResolvedValue({
      kind: "transitioned",
      turn: { ...turnFixture("completed", { id: "turn-0" }), deferredIds: ["in-2"] },
    });

    expect(await admitTurn(step, deps, args(wake))).toEqual({
      kind: "skipped",
      reason: "cooldown",
    });
    expect(deliveryRouter.notifyConversation).not.toHaveBeenCalled();
    expect(stepIds()).not.toContain("in-cooldown-reply");
  });

  it("still skips when the cooldown notice fails to send", async () => {
    const { step, deps, deliveryRouter } = setup({ cooldownState: cooldown(30, 60) });
    deliveryRouter.notifyConversation.mockRejectedValue(new Error("session lookup failed"));

    expect(await admitTurn(step, deps, args())).toEqual({ kind: "skipped", reason: "cooldown" });
  });

  it("admits a probe once the cooldown has elapsed on the database's clock, recording its epoch", async () => {
    const elapsed = cooldown(90, 60);
    const { step, deps } = setup({ cooldownState: elapsed });

    expect(await admitTurn(step, deps, args())).toMatchObject({
      kind: "admitted",
      turn: { probedCooldownEpoch: elapsed.lastErroredAt },
    });
  });
});
