import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import {
  type CheckConversationIdleDeps,
  checkConversationIdle,
} from "./check-conversation-idle.js";

const REPLY = "03-reply";
const NEWER_REPLY = "05-reply";

/**
 * A conversation whose newest chat reply is `newestReply` (none when null),
 * and whether it has a waiting row: a `pending` or `claimed` chat inbound.
 */
function deps(state: { newestReply: string | null; waiting: boolean }) {
  const agentStore = mock<CheckConversationIdleDeps["agentStore"]>();
  agentStore.getLastAssistantMessage.mockResolvedValue(
    state.newestReply === null
      ? undefined
      : { id: state.newestReply, lastInboundMessageId: "01-inbound" },
  );
  agentStore.hasWaitingInbound.mockResolvedValue(state.waiting);
  return { runInTx: fakeRunInTx, agentStore } satisfies CheckConversationIdleDeps;
}

const fire = { conversationId: "conv-1", messageId: REPLY };

describe("checkConversationIdle", () => {
  it("is idle when the fired reply is the newest and no row waits", async () => {
    const d = deps({ newestReply: REPLY, waiting: false });

    expect(await checkConversationIdle(d, fire)).toEqual({ kind: "idle" });
    expect(d.agentStore.hasWaitingInbound).toHaveBeenCalledWith(expect.anything(), "conv-1");
  });

  it("is not idle while a row waits, whatever its id", async () => {
    // A row a cooldown or a deferral holds back is pending below the reply's id.
    const d = deps({ newestReply: REPLY, waiting: true });

    expect(await checkConversationIdle(d, fire)).toEqual({
      kind: "not_idle",
      reason: "unanswered_inbound",
    });
  });

  it("is not idle when a newer reply superseded the fired one", async () => {
    const d = deps({ newestReply: NEWER_REPLY, waiting: false });

    expect(await checkConversationIdle(d, fire)).toEqual({
      kind: "not_idle",
      reason: "superseded",
    });
  });

  it("is not idle when the conversation has no chat reply", async () => {
    const d = deps({ newestReply: null, waiting: false });

    expect(await checkConversationIdle(d, fire)).toEqual({
      kind: "not_idle",
      reason: "superseded",
    });
  });
});
