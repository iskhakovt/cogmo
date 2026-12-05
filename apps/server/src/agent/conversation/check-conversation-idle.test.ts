import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import {
  type CheckConversationIdleDeps,
  checkConversationIdle,
} from "./check-conversation-idle.js";

/**
 * A conversation whose newest chat reply is `newestReply` (none when null),
 * cursored on `inbound-0`, with `waiting` chat inbounds past that cursor.
 */
function deps(state: { newestReply: string | null; waiting: number }) {
  const agentStore = mock<CheckConversationIdleDeps["agentStore"]>();
  agentStore.getLastAssistantMessage.mockResolvedValue(
    state.newestReply === null
      ? undefined
      : { id: state.newestReply, lastInboundMessageId: "inbound-0" },
  );
  const transportStore = mock<CheckConversationIdleDeps["transportStore"]>();
  transportStore.getUnbatchedInbound.mockResolvedValue(
    Array.from({ length: state.waiting }, (_, i) => ({
      id: `inbound-${i + 1}`,
      content: "hi",
      source: "user" as const,
    })),
  );
  return {
    runInTx: fakeRunInTx,
    agentStore,
    transportStore,
  } satisfies CheckConversationIdleDeps;
}

const fire = { conversationId: "conv-1", messageId: "reply-1" };

describe("checkConversationIdle", () => {
  it("is idle when the fired reply is the newest and nothing waits past it", async () => {
    const d = deps({ newestReply: "reply-1", waiting: 0 });

    expect(await checkConversationIdle(d, fire)).toEqual({ kind: "idle" });
    expect(d.transportStore.getUnbatchedInbound).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
      "inbound-0",
    );
  });

  it("is not idle when a newer reply superseded the fired one", async () => {
    const d = deps({ newestReply: "reply-2", waiting: 0 });

    expect(await checkConversationIdle(d, fire)).toEqual({
      kind: "not_idle",
      reason: "superseded",
    });
  });

  it("is not idle while an inbound waits past the fired reply's cursor", async () => {
    const d = deps({ newestReply: "reply-1", waiting: 1 });

    expect(await checkConversationIdle(d, fire)).toEqual({
      kind: "not_idle",
      reason: "unanswered_inbound",
    });
  });

  it("is not idle when the conversation has no chat reply", async () => {
    const d = deps({ newestReply: null, waiting: 0 });

    expect(await checkConversationIdle(d, fire)).toEqual({
      kind: "not_idle",
      reason: "superseded",
    });
  });
});
