import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { fakeDurable } from "../../test/fake-durable.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { DebounceConfig } from "../debounce.js";
import type { AgentStore, Profile } from "../store/index.js";
import type { CooldownState } from "../store/schema.js";
import { admitTurn } from "./admit-turn.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

interface Setup {
  lastAssistant?: { id: string; lastInboundMessageId: string };
  inbound?: ReadonlyArray<{ id: string; content: string; source: "user" }>;
  cooldownState?: CooldownState | null;
  resumePolicy?: DebounceConfig["resumePolicy"];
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
  agentStore.getLastAssistantMessage.mockResolvedValue(opts.lastAssistant);
  agentStore.getProfile.mockResolvedValue(
    mock<Profile>({ model: "model-a", summarizationModel: null }),
  );
  const transportStore = mock<TransportStore>();
  transportStore.getUnbatchedInbound.mockResolvedValue(
    opts.inbound ?? [{ id: "in-2", content: "hello", source: "user" }],
  );
  const deliveryRouter = mock<DeliveryRouter>();
  const step = fakeDurable();
  const deps = {
    runInTx: fakeRunInTx,
    agentStore,
    transportStore,
    deliveryRouter,
    resumePolicy: opts.resumePolicy ?? "debounce",
  };
  return { step, stepIds: step.stepIds, deps, agentStore, transportStore, deliveryRouter };
}

const args = (triggerInboundId: string | null) => ({
  conversationId: "conv",
  triggerInboundId,
  turnLogger: logger,
});

describe("admitTurn", () => {
  it("admits a fresh trigger with the snapshot and the unbatched batch", async () => {
    const { step, stepIds, deps, transportStore } = setup({
      lastAssistant: { id: "msg-1", lastInboundMessageId: "in-1" },
    });
    const admission = await admitTurn(step, deps, args("in-2"));
    expect(admission).toMatchObject({
      kind: "admitted",
      snapshot: { profileId: "profile", model: "model-a", summarizationModel: "model-a" },
      inboundMessages: [{ id: "in-2" }],
    });
    expect(transportStore.getUnbatchedInbound).toHaveBeenCalledWith(
      expect.anything(),
      "conv",
      "in-1",
    );
    expect(stepIds()).toEqual([
      "load-conversation",
      "last-assistant",
      "load-turn-snapshot",
      "load-inbound",
    ]);
  });

  it("skips a trigger an earlier turn already consumed when nothing is unbatched", async () => {
    const { step, deps } = setup({
      lastAssistant: { id: "msg-1", lastInboundMessageId: "in-5" },
      inbound: [],
    });
    expect(await admitTurn(step, deps, args("in-3"))).toEqual({ kind: "skipped", reason: "stale" });
  });

  // Ids below share one prefix so they order as UUIDv7s do across tables:
  // inbound 2, reply 5, inbound 7.
  describe("a trigger behind a newer unbatched inbound", () => {
    it("admits the unbatched inbound when the trigger is at or below the cursor", async () => {
      const { step, deps } = setup({
        lastAssistant: { id: "id-5-msg", lastInboundMessageId: "id-4-in" },
        inbound: [{ id: "id-7-in", content: "later", source: "user" }],
      });
      expect(await admitTurn(step, deps, args("id-2-in"))).toMatchObject({
        kind: "admitted",
        inboundMessages: [{ id: "id-7-in" }],
      });
    });

    it("skips the newer inbound's own trigger once a turn has batched it", async () => {
      const { step, deps } = setup({
        lastAssistant: { id: "id-8-msg", lastInboundMessageId: "id-7-in" },
        inbound: [],
      });
      expect(await admitTurn(step, deps, args("id-7-in"))).toEqual({
        kind: "skipped",
        reason: "stale",
      });
    });

    it("admits under await_input when the unbatched inbound follows the last reply", async () => {
      const { step, deps } = setup({
        lastAssistant: { id: "id-5-msg", lastInboundMessageId: "id-1-in" },
        inbound: [
          { id: "id-2-in", content: "during the turn", source: "user" },
          { id: "id-7-in", content: "after the reply", source: "user" },
        ],
        resumePolicy: "await_input",
      });
      expect(await admitTurn(step, deps, args("id-2-in"))).toMatchObject({
        kind: "admitted",
        inboundMessages: [{ id: "id-2-in" }, { id: "id-7-in" }],
      });
    });

    it("skips under await_input when every unbatched inbound predates the last reply", async () => {
      const { step, deps } = setup({
        lastAssistant: { id: "id-5-msg", lastInboundMessageId: "id-1-in" },
        inbound: [{ id: "id-2-in", content: "during the turn", source: "user" }],
        resumePolicy: "await_input",
      });
      expect(await admitTurn(step, deps, args("id-1-in"))).toEqual({
        kind: "skipped",
        reason: "await_input",
      });
    });

    it("decides from the memoized load-inbound, not this invocation's read", async () => {
      const step = fakeDurable({
        memo: {
          "last-assistant": { id: "id-5-msg", lastInboundMessageId: "id-4-in" },
          "load-inbound": [{ id: "id-7-in", content: "later", source: "user" }],
        },
      });
      const { deps, transportStore } = setup({ inbound: [] });
      expect(await admitTurn(step, deps, args("id-2-in"))).toMatchObject({
        kind: "admitted",
        inboundMessages: [{ id: "id-7-in" }],
      });
      expect(transportStore.getUnbatchedInbound).not.toHaveBeenCalled();
      expect(step.stepIds()).toEqual([
        "load-conversation",
        "last-assistant",
        "load-turn-snapshot",
        "load-inbound",
      ]);
    });
  });

  it("replays a run that passed the guards from its memos, with the same steps", async () => {
    const step = fakeDurable({
      memo: {
        "last-assistant": { id: "id-5-msg", lastInboundMessageId: "id-4-in" },
        "load-inbound": [{ id: "id-6-in", content: "hello", source: "user" }],
      },
    });
    const { deps, transportStore } = setup({ resumePolicy: "await_input", inbound: [] });
    expect(await admitTurn(step, deps, args("id-6-in"))).toMatchObject({
      kind: "admitted",
      inboundMessages: [{ id: "id-6-in" }],
    });
    expect(transportStore.getUnbatchedInbound).not.toHaveBeenCalled();
    expect(step.stepIds()).toEqual([
      "load-conversation",
      "last-assistant",
      "load-turn-snapshot",
      "load-inbound",
    ]);
  });

  it("skips a trigger older than the last reply under await_input", async () => {
    const { step, deps } = setup({
      lastAssistant: { id: "msg-5", lastInboundMessageId: "in-1" },
      resumePolicy: "await_input",
    });
    expect(await admitTurn(step, deps, args("in-2"))).toEqual({
      kind: "skipped",
      reason: "await_input",
    });
  });

  it("skips a flush with nothing unbatched", async () => {
    const { step, deps } = setup({ inbound: [] });
    expect(await admitTurn(step, deps, args(null))).toEqual({
      kind: "skipped",
      reason: "no_messages",
    });
  });

  it("replies with the cooldown notice and skips while the cooldown is open", async () => {
    const { step, stepIds, deps, deliveryRouter } = setup({
      cooldownState: {
        lastErroredAt: new Date().toISOString(),
        cooldownSeconds: 3600,
        consecutiveFailures: 1,
      },
    });
    expect(await admitTurn(step, deps, args("in-2"))).toEqual({
      kind: "skipped",
      reason: "cooldown",
    });
    expect(stepIds().at(-1)).toBe("in-cooldown-reply");
    expect(deliveryRouter.notifyConversation).toHaveBeenCalledWith("conv", expect.any(String));
  });

  it("still skips when the cooldown notice fails to send", async () => {
    const { step, deps, deliveryRouter } = setup({
      cooldownState: {
        lastErroredAt: new Date().toISOString(),
        cooldownSeconds: 3600,
        consecutiveFailures: 1,
      },
    });
    deliveryRouter.notifyConversation.mockRejectedValue(new Error("no session"));
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      expect(await admitTurn(step, deps, args("in-2"))).toEqual({
        kind: "skipped",
        reason: "cooldown",
      });
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("admits a probe turn once the cooldown has elapsed", async () => {
    const { step, deps } = setup({
      cooldownState: {
        lastErroredAt: "2020-01-01T00:00:00.000Z",
        cooldownSeconds: 60,
        consecutiveFailures: 1,
      },
    });
    expect((await admitTurn(step, deps, args("in-2"))).kind).toBe("admitted");
  });
});
