import { describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.js";
import { mockTransportStore } from "../../test/factories.js";
import { rotateSessions } from "./rotate-sessions.js";

const FAKE_TX = { __mockTx: true } as never;

describe("rotateSessions", () => {
  it("swaps every channel onto the conversation, keeping each one's receive mode", async () => {
    const transportStore = mockTransportStore();

    await rotateSessions({ transportStore }, FAKE_TX, {
      conversationId: "conv-fresh",
      channels: [
        { channelId: "ch-tg", platformAddress: "chat-42", receive: "routed" },
        { channelId: "ch-web", platformAddress: "tab-7", receive: "all" },
      ],
    });

    expect(transportStore.moveSession).toHaveBeenCalledTimes(2);
    expect(transportStore.moveSession).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      "ch-tg",
      "chat-42",
      { conversationId: "conv-fresh", receive: "routed" },
    );
    expect(transportStore.moveSession).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      "ch-web",
      "tab-7",
      { conversationId: "conv-fresh", receive: "all" },
    );
  });

  it("logs the session each swap closed, without its address", async () => {
    const transportStore = mockTransportStore({
      moveSession: vi.fn().mockResolvedValue({
        session: {
          id: "session-new",
          channelId: "ch-tg",
          platformAddress: "chat-42",
          conversationId: "conv-fresh",
          status: "active",
          receive: "routed",
        },
        closedIds: ["session-old"],
      }),
    });
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    try {
      await rotateSessions({ transportStore }, FAKE_TX, {
        conversationId: "conv-fresh",
        channels: [{ channelId: "ch-tg", platformAddress: "chat-42", receive: "routed" }],
      });
      expect(info).toHaveBeenCalledWith(
        {
          channelId: "ch-tg",
          sessionId: "session-new",
          closedSessionIds: ["session-old"],
        },
        expect.stringContaining("rotate closed"),
      );
    } finally {
      info.mockRestore();
    }
  });

  it("swaps nothing for no channels", async () => {
    const transportStore = mockTransportStore();
    await rotateSessions({ transportStore }, FAKE_TX, { conversationId: "conv", channels: [] });
    expect(transportStore.moveSession).not.toHaveBeenCalled();
  });
});
