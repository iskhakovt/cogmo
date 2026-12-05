import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import {
  type CheckConversationIdleDeps,
  checkConversationIdle,
} from "./check-conversation-idle.js";

// Ids sort as UUIDv7s do, across inbounds and replies: by creation.
const CURSOR = "01-inbound";
const BUFFERED = "02-inbound";
const REPLY = "03-reply";
const NEWER_REPLY = "05-reply";
const NEWER_INBOUND = "04-inbound";

/**
 * A conversation whose newest chat reply is `newestReply` (none when null),
 * cursored on `CURSOR`, holding the unbatched chat inbounds `inbounds`. The
 * fake store returns those ordered after the read's `afterId`, as the real one does.
 */
function deps(state: { newestReply: string | null; inbounds: string[] }) {
  const agentStore = mock<CheckConversationIdleDeps["agentStore"]>();
  agentStore.getLastAssistantMessage.mockResolvedValue(
    state.newestReply === null
      ? undefined
      : { id: state.newestReply, lastInboundMessageId: CURSOR },
  );
  const transportStore = mock<CheckConversationIdleDeps["transportStore"]>();
  transportStore.getUnbatchedInbound.mockImplementation(async (_tx, _conversationId, afterId) =>
    state.inbounds
      .filter((id) => afterId === null || id > afterId)
      .map((id) => ({ id, content: "hi", source: "user" as const })),
  );
  return {
    runInTx: fakeRunInTx,
    agentStore,
    transportStore,
  } satisfies CheckConversationIdleDeps;
}

const fire = { conversationId: "conv-1", messageId: REPLY };

describe("checkConversationIdle", () => {
  it("is idle when the fired reply is the newest and nothing waits past it", async () => {
    const d = deps({ newestReply: REPLY, inbounds: [] });

    expect(await checkConversationIdle(d, fire)).toEqual({ kind: "idle" });
  });

  it("is idle when the only unanswered inbound came before the fired reply", async () => {
    // `await_input` leaves an inbound sent during the turn unbatched until the
    // next one arrives; its `inbound/arrived` preceded the reply's window.
    const d = deps({ newestReply: REPLY, inbounds: [BUFFERED] });

    expect(await checkConversationIdle(d, fire)).toEqual({ kind: "idle" });
  });

  it("is not idle while an inbound newer than the fired reply waits", async () => {
    const d = deps({ newestReply: REPLY, inbounds: [BUFFERED, NEWER_INBOUND] });

    expect(await checkConversationIdle(d, fire)).toEqual({
      kind: "not_idle",
      reason: "unanswered_inbound",
    });
  });

  it("is not idle when a newer reply superseded the fired one", async () => {
    const d = deps({ newestReply: NEWER_REPLY, inbounds: [] });

    expect(await checkConversationIdle(d, fire)).toEqual({
      kind: "not_idle",
      reason: "superseded",
    });
  });

  it("is not idle when the conversation has no chat reply", async () => {
    const d = deps({ newestReply: null, inbounds: [] });

    expect(await checkConversationIdle(d, fire)).toEqual({
      kind: "not_idle",
      reason: "superseded",
    });
  });
});
