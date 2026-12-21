import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.js";
import { asBatchAdapter, expectDefined } from "../../test/assertions.js";
import {
  makeStepRun,
  mockAttachmentStore,
  mockInngest,
  mockTransport,
} from "../../test/factories.js";
import { handleDirectInbound, setup } from "./direct.js";

const activeSession = {
  id: "session-1",
  channelId: "direct-ch",
  platformAddress: "console-0",
  conversationId: "conv-1",
  status: "active",
  receive: "routed",
};

/** A registered client's session address: `<clientId>/<address>`. */
const CLIENT_SESSION = "0193e3c4-1d2a-7b3c-8d4e-5f6a7b8c9d0e/main";

const baseEvent = {
  data: {
    platformAddress: "console-0",
    text: "hello",
    platformTs: "2026-01-01T00:00:00Z",
  },
};

function makeTransport(overrides?: Partial<ReturnType<typeof mockTransport>>) {
  return mockTransport({
    resolveSession: vi.fn().mockResolvedValue(activeSession),
    createConversation: vi
      .fn()
      .mockResolvedValue(ok({ ...activeSession, profileName: "assistant" })),
    emit: vi.fn().mockResolvedValue(ok(undefined)),
    ...overrides,
  });
}

async function setupAdapter(transportOverrides?: Partial<ReturnType<typeof mockTransport>>) {
  const transport = makeTransport(transportOverrides);
  const inngest = mockInngest();

  const result = await setup({
    channelId: "direct-ch",
    credentials: {},
    transport,
    inngest,
    attachments: mockAttachmentStore(),
    boundary: { promptTimeoutMs: 30000, minUserTurns: 3 },
  });

  return { transport, adapter: asBatchAdapter(result.adapter), inngest };
}

describe("direct adapter", () => {
  describe("handleDirectInbound", () => {
    it("resolves session and emits via transport", async () => {
      const transport = makeTransport();

      await handleDirectInbound({ transport }, baseEvent.data, makeStepRun());

      expect(transport.resolveSession).toHaveBeenCalledWith("console-0");
      expect(transport.emit).toHaveBeenCalledWith("session-1", "hello", expect.any(Date));
    });

    it("creates conversation when no session exists", async () => {
      const transport = makeTransport({ resolveSession: vi.fn().mockResolvedValue(null) });

      await handleDirectInbound({ transport }, baseEvent.data, makeStepRun());

      expect(transport.createConversation).toHaveBeenCalledWith("console-0", "console-0", {
        isPrivate: true,
      });
    });

    it("handles /new by closing the address's active session in one statement", async () => {
      const transport = makeTransport();

      const result = await handleDirectInbound(
        { transport },
        { ...baseEvent.data, text: "/new" },
        makeStepRun(),
      );

      expect(transport.closeActiveSession).toHaveBeenCalledWith(baseEvent.data.platformAddress);
      expect(transport.resolveSession).not.toHaveBeenCalled();
      expect(result).toEqual({ status: "new_conversation" });
    });

    it("handles /new when the address has no active session", async () => {
      const transport = makeTransport({
        closeActiveSession: vi.fn().mockResolvedValue({ kind: "none" }),
      });
      const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

      try {
        const result = await handleDirectInbound(
          { transport },
          { ...baseEvent.data, text: "/new" },
          makeStepRun(),
        );

        expect(result).toEqual({ status: "new_conversation" });
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({ platformAddress: baseEvent.data.platformAddress }),
          expect.stringContaining("no active session"),
        );
      } finally {
        info.mockRestore();
      }
    });

    it.each([
      ["a message", "hello"],
      ["/new", "/new"],
    ])("refuses %s for a client's address, touching no session", async (_label, text) => {
      const transport = makeTransport();
      const platformAddress = "0193a4f2-7c1e-7d3a-9b2c-5e6f7a8b9c0d/laptop";

      const result = await handleDirectInbound(
        { transport },
        { ...baseEvent.data, platformAddress, text },
        makeStepRun(),
      );

      expect(result).toEqual({ status: "client_address" });
      expect(transport.resolveSession).not.toHaveBeenCalled();
      expect(transport.closeActiveSession).not.toHaveBeenCalled();
      expect(transport.emit).not.toHaveBeenCalled();
    });

    it("keeps an address that only looks like a client's", async () => {
      const transport = makeTransport();

      await handleDirectInbound(
        { transport },
        { ...baseEvent.data, platformAddress: "not-a-uuid/laptop" },
        makeStepRun(),
      );

      expect(transport.emit).toHaveBeenCalledWith("session-1", "hello", expect.any(Date));
    });

    it("completes as rejected, emitting nothing, when the sender has no identity", async () => {
      const transport = makeTransport({
        resolveSession: vi.fn().mockResolvedValue(null),
        createConversation: vi.fn().mockResolvedValue(err({ code: "identity_rejected" })),
      });

      const result = await handleDirectInbound({ transport }, baseEvent.data, makeStepRun());

      expect(result).toEqual({ status: "rejected", reason: { code: "identity_rejected" } });
      expect(transport.emit).not.toHaveBeenCalled();
    });

    it("completes as rejected when the session is gone by emit", async () => {
      const transport = makeTransport({
        emit: vi.fn().mockResolvedValue(err({ code: "session_not_found", sessionId: "session-1" })),
      });

      const result = await handleDirectInbound({ transport }, baseEvent.data, makeStepRun());

      expect(result).toEqual({
        status: "rejected",
        reason: { code: "session_not_found", sessionId: "session-1" },
      });
    });

    it("re-resolves the address once when the session closed between the two steps", async () => {
      const current = { ...activeSession, id: "session-current", conversationId: "conv-current" };
      const transport = makeTransport({
        resolveSession: vi.fn().mockResolvedValueOnce(activeSession).mockResolvedValueOnce(current),
        emit: vi
          .fn()
          .mockResolvedValueOnce(err({ code: "session_closed", sessionId: "session-1" }))
          .mockResolvedValueOnce(ok(undefined)),
      });

      const result = await handleDirectInbound({ transport }, baseEvent.data, makeStepRun());

      expect(transport.emit).toHaveBeenNthCalledWith(
        2,
        "session-current",
        "hello",
        expect.any(Date),
      );
      expect(result).toEqual({ status: "emitted", conversationId: "conv-current" });
    });

    it("completes as rejected when the address has no session left to re-resolve", async () => {
      const transport = makeTransport({
        resolveSession: vi.fn().mockResolvedValueOnce(activeSession).mockResolvedValueOnce(null),
        emit: vi.fn().mockResolvedValue(err({ code: "session_closed", sessionId: "session-1" })),
      });

      const result = await handleDirectInbound({ transport }, baseEvent.data, makeStepRun());

      expect(transport.emit).toHaveBeenCalledOnce();
      expect(result).toEqual({
        status: "rejected",
        reason: { code: "session_closed", sessionId: "session-1" },
      });
    });
  });

  describe("deliver", () => {
    it("emits directOutbound for an unprefixed session and writes no feed entry", async () => {
      const { adapter, inngest, transport } = await setupAdapter();

      await adapter.deliver("console-0", "hi", { messageId: "m-1" });

      expect(inngest.send).toHaveBeenCalledOnce();
      expect(transport.directReplies.write).not.toHaveBeenCalled();
    });

    it("writes a client's reply to its feed under the message, naming its images by key", async () => {
      const { adapter, inngest, transport } = await setupAdapter();

      await adapter.deliver(
        CLIENT_SESSION,
        {
          text: "here",
          images: [{ data: Buffer.from("png"), mediaType: "image/png", path: "generated/a.png" }],
          documents: [{ data: Buffer.from("md"), mediaType: "text/markdown", name: "a.md" }],
        },
        { messageId: "m-1" },
      );

      expect(transport.directReplies.write).toHaveBeenCalledExactlyOnceWith(CLIENT_SESSION, {
        kind: "reply",
        messageId: "m-1",
        text: "here",
        images: [{ key: "generated/a.png", mediaType: "image/png" }],
      });
      expect(inngest.send).not.toHaveBeenCalled();
    });

    it("writes a delivery with no context to a client's feed as a notice", async () => {
      const { adapter, transport } = await setupAdapter();

      await adapter.deliver(CLIENT_SESSION, "Something went wrong.");

      expect(transport.directReplies.write).toHaveBeenCalledExactlyOnceWith(CLIENT_SESSION, {
        kind: "notice",
        text: "Something went wrong.",
      });
    });

    it.each([
      { kind: "exists" as const },
      { kind: "revoked" as const },
      { kind: "no_client" as const },
    ])("returns normally when the feed answers $kind", async (written) => {
      const { adapter, transport } = await setupAdapter();
      vi.mocked(transport.directReplies.write).mockResolvedValue(written);

      await expect(adapter.deliver(CLIENT_SESSION, "hi", { messageId: "m-1" })).resolves.toBe(
        undefined,
      );
    });

    it("rejects when the feed write fails, so the delivery's step retries", async () => {
      const { adapter, transport } = await setupAdapter();
      vi.mocked(transport.directReplies.write).mockRejectedValue(new Error("40001"));

      await expect(adapter.deliver(CLIENT_SESSION, "hi", { messageId: "m-1" })).rejects.toThrow(
        "40001",
      );
    });
  });

  describe("sendVoice", () => {
    it("emits directOutbound with base64 audio + mediaType, content empty", async () => {
      const { adapter, inngest } = await setupAdapter();
      const send = vi.mocked(inngest.send);

      await adapter.sendVoice!("console-0", {
        audio: Buffer.from([0x4f, 0x67, 0x67, 0x53, 0x01, 0x02]),
        mediaType: "audio/ogg",
      });

      expect(send).toHaveBeenCalledTimes(1);
      const event = expectDefined(send.mock.calls[0])[0] as {
        name: string;
        data: Record<string, unknown>;
      };
      expect(event.name).toBe("adapter/direct/outbound");
      expect(event.data).toMatchObject({
        platformAddress: "console-0",
        content: "",
        voice: {
          mediaType: "audio/ogg",
        },
      });
      // base64-encoded round-trips back to the original bytes — guards
      // against accidentally serializing the Buffer object itself.
      const data = (event.data.voice as { data: string }).data;
      expect(Buffer.from(data, "base64").toString("hex")).toBe("4f6767530102");
    });

    it("writes a client's clip to its feed under the message, emitting nothing", async () => {
      const { adapter, inngest, transport } = await setupAdapter();
      const audio = Buffer.from("ogg");

      await adapter.sendVoice!(
        CLIENT_SESSION,
        { audio, mediaType: "audio/ogg" },
        { messageId: "m-1" },
      );

      expect(transport.directReplies.writeVoice).toHaveBeenCalledExactlyOnceWith(CLIENT_SESSION, {
        messageId: "m-1",
        audio,
        mediaType: "audio/ogg",
      });
      expect(inngest.send).not.toHaveBeenCalled();
    });

    it("refuses a client's clip with no message, which only a bug sends", async () => {
      const { adapter, transport } = await setupAdapter();

      await expect(
        adapter.sendVoice!(CLIENT_SESSION, { audio: Buffer.from("x"), mediaType: "audio/ogg" }),
      ).rejects.toThrow("a voice delivery with no message");
      expect(transport.directReplies.writeVoice).not.toHaveBeenCalled();
    });

    it("does not include images or other fields on the voice event", async () => {
      const { adapter, inngest } = await setupAdapter();
      const send = vi.mocked(inngest.send);

      await adapter.sendVoice!("console-0", {
        audio: Buffer.from("x"),
        mediaType: "audio/ogg",
      });

      const event = expectDefined(send.mock.calls[0])[0] as { data: Record<string, unknown> };
      expect(event.data).not.toHaveProperty("images");
    });
  });
});
