import { describe, expect, it, vi } from "vitest";
import { logger } from "../../logger.js";
import { asBatchAdapter, expectDefined } from "../../test/assertions.js";
import { mockAttachmentStore, mockTransport } from "../../test/factories.js";
import { setup } from "./direct.js";

/** A registered client's session address: `<clientId>/<address>`. */
const CLIENT_SESSION = "0193e3c4-1d2a-7b3c-8d4e-5f6a7b8c9d0e/main";

/** A session address with no client prefix, which no client can read. */
const UNPREFIXED_SESSION = "console-0";

async function setupAdapter() {
  const transport = mockTransport();

  const result = await setup({
    channelId: "direct-ch",
    credentials: {},
    transport,
    attachments: mockAttachmentStore(),
    boundary: { promptTimeoutMs: 30000, minUserTurns: 3 },
    linkPreviewsOff: async () => false,
  });

  return { transport, adapter: asBatchAdapter(result.adapter) };
}

describe("direct adapter", () => {
  describe("deliver", () => {
    it.each([
      ["a reply", { messageId: "m-1" }],
      ["a notice", undefined],
    ])(
      "drops %s to an unprefixed session with a debug line, sending nothing",
      async (_label, context) => {
        const { adapter, transport } = await setupAdapter();
        const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);

        try {
          await expect(
            adapter.deliver(
              UNPREFIXED_SESSION,
              {
                text: "hi",
                images: [
                  { data: Buffer.from("png"), mediaType: "image/png", path: "generated/a.png" },
                ],
              },
              context,
            ),
          ).resolves.toBe(undefined);

          expect(transport.directReplies.write).not.toHaveBeenCalled();
          expect(debug).toHaveBeenCalledExactlyOnceWith(
            { part: "text" },
            expect.stringContaining("no client"),
          );
        } finally {
          debug.mockRestore();
        }
      },
    );

    it("writes a client's reply to its feed under the message, naming its images by key", async () => {
      const { adapter, transport } = await setupAdapter();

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
    it("drops a clip to an unprefixed session with a debug line, sending nothing", async () => {
      const { adapter, transport } = await setupAdapter();
      const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);

      try {
        await expect(
          expectDefined(adapter.sendVoice, "sendVoice")(
            UNPREFIXED_SESSION,
            { audio: Buffer.from("ogg"), mediaType: "audio/ogg" },
            { messageId: "m-1" },
          ),
        ).resolves.toBe(undefined);

        expect(transport.directReplies.writeVoice).not.toHaveBeenCalled();
        expect(debug).toHaveBeenCalledExactlyOnceWith(
          { part: "voice" },
          expect.stringContaining("no client"),
        );
      } finally {
        debug.mockRestore();
      }
    });

    it("writes a client's clip to its feed under the message, emitting nothing", async () => {
      const { adapter, transport } = await setupAdapter();
      const audio = Buffer.from("ogg");

      await expectDefined(adapter.sendVoice, "sendVoice")(
        CLIENT_SESSION,
        { audio, mediaType: "audio/ogg" },
        { messageId: "m-1" },
      );

      expect(transport.directReplies.writeVoice).toHaveBeenCalledExactlyOnceWith(CLIENT_SESSION, {
        messageId: "m-1",
        audio,
        mediaType: "audio/ogg",
      });
    });

    it("refuses a client's clip with no message, which only a bug sends", async () => {
      const { adapter, transport } = await setupAdapter();

      await expect(
        expectDefined(adapter.sendVoice, "sendVoice")(CLIENT_SESSION, {
          audio: Buffer.from("x"),
          mediaType: "audio/ogg",
        }),
      ).rejects.toThrow("a voice delivery with no message");
      expect(transport.directReplies.writeVoice).not.toHaveBeenCalled();
    });
  });
});

describe("direct adapter posting a scheduled skill's result", () => {
  const post = (platformAddress: string) =>
    ({
      kind: "post_skill_result",
      platformAddress,
      messageId: "r-1",
      conversationId: "c-1",
      text: "EUR 1.09",
    }) as const;

  it.each([
    [{ kind: "appended" as const, position: 1 }, "posted"],
    [{ kind: "revoked" as const }, "post_failed"],
  ])("writes it to the client's feed as a notice, answering %j as %s", async (written, outcome) => {
    const { adapter, transport } = await setupAdapter();
    vi.mocked(transport.directReplies.write).mockResolvedValue(written);

    expect(await expectDefined(adapter.act, "act")(post(CLIENT_SESSION))).toEqual({
      kind: "performed",
      action: "post_skill_result",
      outcome,
    });
    expect(transport.directReplies.write).toHaveBeenCalledExactlyOnceWith(CLIENT_SESSION, {
      kind: "notice",
      text: "EUR 1.09",
    });
  });

  it("answers a failed write as failed, without a throw", async () => {
    const { adapter, transport } = await setupAdapter();
    vi.mocked(transport.directReplies.write).mockRejectedValue(new Error("40001"));

    expect(await expectDefined(adapter.act, "act")(post(CLIENT_SESSION))).toMatchObject({
      outcome: "post_failed",
    });
  });

  it("has nowhere to write it for a session no client reads", async () => {
    const { adapter, transport } = await setupAdapter();
    expect(await expectDefined(adapter.act, "act")(post(UNPREFIXED_SESSION))).toEqual({
      kind: "unsupported",
    });
    expect(transport.directReplies.write).not.toHaveBeenCalled();
  });
});
