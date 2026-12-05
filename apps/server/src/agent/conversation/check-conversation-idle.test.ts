import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import {
  type CheckConversationIdleDeps,
  checkConversationIdle,
} from "./check-conversation-idle.js";

const NOW = new Date("2026-12-05T12:00:00.000Z");
const IDLE_MS = 60 * 60_000;

function deps(state: {
  lastMessageAt: Date | null | "missing";
  cursor: string | null;
  waiting: number;
}) {
  const agentStore = mock<CheckConversationIdleDeps["agentStore"]>();
  agentStore.getConversationStats.mockResolvedValue(
    state.lastMessageAt === "missing"
      ? undefined
      : { createdAt: NOW, messageCount: 2, lastMessageAt: state.lastMessageAt },
  );
  agentStore.getLastAssistantMessage.mockResolvedValue(
    state.cursor === null ? undefined : { id: "reply-1", lastInboundMessageId: state.cursor },
  );
  const transportStore = mock<CheckConversationIdleDeps["transportStore"]>();
  transportStore.getUnbatchedInbound.mockResolvedValue(
    Array.from({ length: state.waiting }, (_, i) => ({
      id: `inbound-${i}`,
      content: "hi",
      source: "user" as const,
    })),
  );
  return {
    runInTx: fakeRunInTx,
    agentStore,
    transportStore,
    idleTimeoutMs: IDLE_MS,
    now: () => NOW,
  } satisfies CheckConversationIdleDeps;
}

const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe("checkConversationIdle", () => {
  it("is idle when the newest message is a full timeout old and nothing waits past the reply", async () => {
    const d = deps({ lastMessageAt: ago(IDLE_MS), cursor: "inbound-0", waiting: 0 });

    expect(await checkConversationIdle(d, { conversationId: "conv-1" })).toEqual({ kind: "idle" });
    expect(d.transportStore.getUnbatchedInbound).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
      "inbound-0",
    );
  });

  it("is not idle while the newest message is younger than the timeout", async () => {
    const d = deps({ lastMessageAt: ago(IDLE_MS - 1), cursor: "inbound-0", waiting: 0 });

    expect(await checkConversationIdle(d, { conversationId: "conv-1" })).toEqual({
      kind: "not_idle",
      reason: "recent_message",
    });
  });

  it("is not idle while an inbound waits past the newest reply's cursor", async () => {
    const d = deps({ lastMessageAt: ago(2 * IDLE_MS), cursor: "inbound-0", waiting: 1 });

    expect(await checkConversationIdle(d, { conversationId: "conv-1" })).toEqual({
      kind: "not_idle",
      reason: "unanswered_inbound",
    });
  });

  it("reads every chat inbound as waiting when the conversation has no reply", async () => {
    const d = deps({ lastMessageAt: null, cursor: null, waiting: 1 });

    expect(await checkConversationIdle(d, { conversationId: "conv-1" })).toEqual({
      kind: "not_idle",
      reason: "unanswered_inbound",
    });
    expect(d.transportStore.getUnbatchedInbound).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
      null,
    );
  });

  it("is not idle for a conversation that no longer exists", async () => {
    const d = deps({ lastMessageAt: "missing", cursor: null, waiting: 0 });

    expect(await checkConversationIdle(d, { conversationId: "conv-1" })).toEqual({
      kind: "not_idle",
      reason: "conversation_missing",
    });
  });
});
