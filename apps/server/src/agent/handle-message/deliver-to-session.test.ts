import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import {
  FAKE_TX,
  fakeReplyDeliveries,
  fakeRunInTx,
  mockTransportStore,
  mockVoiceBundle,
} from "../../test/factories.js";
import { mockBotApi, resetGrammyMock } from "../../test/telegram/grammy-mock.js";
import { createAdapter } from "../../test/telegram/harness.js";
import { createDeliveryRouter } from "../../transport/delivery-router.js";
import type { ReplyDeliveryPart } from "../../transport/store/schema.js";
import {
  type DeliverToSessionArgs,
  type DeliverToSessionDeps,
  deliverToSession,
} from "./deliver-to-session.js";

vi.mock("grammy", async () => (await import("../../test/telegram/grammy-mock.js")).grammyModule);

const IMAGE_TURN: Message[] = [
  {
    role: "assistant",
    content: [{ type: "tool_use", id: "t1", name: "generate_image", input: {} }],
  },
  {
    role: "user",
    content: [
      {
        type: "tool_result",
        toolUseId: "t1",
        content: JSON.stringify({ path: "generated/a.png", mediaType: "image/png" }),
      },
    ],
  },
  {
    role: "assistant",
    content: [{ type: "tool_use", id: "t2", name: "generate_image", input: {} }],
  },
  {
    role: "user",
    content: [
      {
        type: "tool_result",
        toolUseId: "t2",
        content: JSON.stringify({ path: "generated/missing.png", mediaType: "image/png" }),
      },
    ],
  },
  { role: "assistant", content: [{ type: "text", text: "here" }] },
];

/** One row of `part` in `status`, and deps around it. */
async function setup(row: { part: ReplyDeliveryPart; status: "owed" | "streamed" }) {
  const deliveries = fakeReplyDeliveries();
  await deliveries.store.insertReplyDeliveries(FAKE_TX, {
    replyMessageId: "reply-1",
    ownerWorkflowId: "run-1",
    deliveries: [{ sessionId: "session-1", ...row }],
  });
  const deliveryRouter = mock<DeliverToSessionDeps["deliveryRouter"]>();
  deliveryRouter.sendToSession.mockResolvedValue(ok(undefined));
  const getVoiceMaxReplyChars = vi.fn().mockResolvedValue(null);
  const download = vi.fn(async (path: string) => {
    if (path === "generated/missing.png") throw new Error("NoSuchKey");
    return Buffer.from(path);
  });
  const deps: DeliverToSessionDeps = {
    runInTx: fakeRunInTx,
    transportStore: { ...deliveries.store, getVoiceMaxReplyChars },
    attachments: { download },
    deliveryRouter,
  };
  const args: DeliverToSessionArgs = {
    deliveryId: "delivery-1",
    conversationId: "conv-1",
    reply: { text: "hello", newMessages: [{ role: "assistant", content: "hello" }] },
    mediaSent: [],
    voiceBundle: mockVoiceBundle(),
    turnLogger: logger,
  };
  return { deps, args, rows: deliveries.rows, deliveryRouter, getVoiceMaxReplyChars, download };
}

describe("deliverToSession", () => {
  it("sends an owed text row's reply and media, skipping a download that fails, and settles it delivered", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });

    const outcome = await deliverToSession(deps, {
      ...args,
      reply: { text: "here", newMessages: IMAGE_TURN },
    });

    expect(outcome).toEqual({ kind: "delivered" });
    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith("session-1", {
      kind: "text",
      content: "here",
      images: [{ data: Buffer.from("generated/a.png"), mediaType: "image/png" }],
    });
    expect(rows[0]).toMatchObject({ status: "delivered", reason: null });
  });

  it("sends a stream session only the media its stream didn't already send", async () => {
    const { deps, args, deliveryRouter, download } = await setup({ part: "text", status: "owed" });

    await deliverToSession(deps, {
      ...args,
      reply: { text: "here", newMessages: IMAGE_TURN },
      mediaSent: [{ sessionId: "session-1", paths: ["generated/missing.png"] }],
    });

    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith("session-1", {
      kind: "text",
      content: "here",
      images: [{ data: Buffer.from("generated/a.png"), mediaType: "image/png" }],
    });
    expect(download).toHaveBeenCalledExactlyOnceWith("generated/a.png");
  });

  it("settles a row whose session refuses the part as skipped (refused)", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });
    deliveryRouter.sendToSession.mockResolvedValue(err({ kind: "refused" }));

    expect(await deliverToSession(deps, args)).toEqual({ kind: "skipped", reason: "refused" });
    expect(rows[0]).toMatchObject({ status: "skipped", reason: "refused" });
  });

  it("synthesizes an owed voice row and sends the clip", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "voice", status: "owed" });
    const audio = Buffer.from([1, 2]);
    const tts = vi.fn().mockResolvedValue({ audio, mediaType: "audio/ogg" });

    const outcome = await deliverToSession(deps, {
      ...args,
      voiceBundle: mockVoiceBundle({ tts: { name: "openai", tts } }),
    });

    expect(outcome).toEqual({ kind: "delivered" });
    expect(tts).toHaveBeenCalledWith({
      text: "hello",
      voice: "alloy",
      model: "gpt-4o-mini-tts",
      format: "ogg",
    });
    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith("session-1", {
      kind: "voice",
      audio: { audio, mediaType: "audio/ogg" },
    });
    expect(rows[0]).toMatchObject({ status: "delivered" });
  });

  it("refuses a voice row with no TTS provider, sending nothing", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "voice", status: "owed" });

    expect(await deliverToSession(deps, { ...args, voiceBundle: undefined })).toEqual({
      kind: "skipped",
      reason: "refused",
    });
    expect(deliveryRouter.sendToSession).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ status: "skipped", reason: "refused" });
  });

  it("refuses a voice row over the cap, sending the session a note instead of a clip", async () => {
    const { deps, args, rows, deliveryRouter, getVoiceMaxReplyChars } = await setup({
      part: "voice",
      status: "owed",
    });
    getVoiceMaxReplyChars.mockResolvedValue(3);
    const tts = vi.fn();

    const outcome = await deliverToSession(deps, {
      ...args,
      voiceBundle: mockVoiceBundle({ tts: { name: "openai", tts } }),
    });

    expect(outcome).toEqual({ kind: "skipped", reason: "refused" });
    expect(tts).not.toHaveBeenCalled();
    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith("session-1", {
      kind: "text",
      content: expect.stringContaining("too long for voice"),
    });
    expect(rows[0]).toMatchObject({ status: "skipped", reason: "refused" });
  });

  it("still settles an over-cap voice row when its note fails", async () => {
    const { deps, args, rows, deliveryRouter, getVoiceMaxReplyChars } = await setup({
      part: "voice",
      status: "owed",
    });
    getVoiceMaxReplyChars.mockResolvedValue(3);
    deliveryRouter.sendToSession.mockRejectedValue(new Error("rate limited"));

    expect(await deliverToSession(deps, args)).toEqual({ kind: "skipped", reason: "refused" });
    expect(rows[0]).toMatchObject({ status: "skipped", reason: "refused" });
  });

  it("caps voice at 700 characters when no channel sets a cap", async () => {
    const { deps, args, deliveryRouter } = await setup({ part: "voice", status: "owed" });
    const tts = vi.fn();

    await deliverToSession(deps, {
      ...args,
      reply: { text: "x".repeat(701), newMessages: [] },
      voiceBundle: mockVoiceBundle({ tts: { name: "openai", tts } }),
    });

    expect(tts).not.toHaveBeenCalled();
    expect(deliveryRouter.sendToSession).toHaveBeenCalledWith("session-1", {
      kind: "text",
      content: expect.stringContaining("too long for voice"),
    });
  });

  it("sends nothing for a row already settled, and returns its status", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });
    const first = rows[0];
    if (first !== undefined) first.status = "delivered";

    expect(await deliverToSession(deps, args)).toEqual({ kind: "settled", status: "delivered" });
    expect(deliveryRouter.sendToSession).not.toHaveBeenCalled();
  });

  it("sends nothing for a streamed row", async () => {
    const { deps, args, deliveryRouter } = await setup({ part: "text", status: "streamed" });

    expect(await deliverToSession(deps, args)).toEqual({ kind: "settled", status: "streamed" });
    expect(deliveryRouter.sendToSession).not.toHaveBeenCalled();
  });

  it("returns gone for a row that no longer exists", async () => {
    const { deps, args, deliveryRouter } = await setup({ part: "text", status: "owed" });

    expect(await deliverToSession(deps, { ...args, deliveryId: "delivery-9" })).toEqual({
      kind: "gone",
    });
    expect(deliveryRouter.sendToSession).not.toHaveBeenCalled();
  });

  it("returns the status another writer settled the row to after the send", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });
    deliveryRouter.sendToSession.mockImplementation(async () => {
      const row = rows[0];
      if (row !== undefined) {
        row.status = "failed";
        row.reason = "out_of_attempts";
      }
      return ok(undefined);
    });

    expect(await deliverToSession(deps, args)).toEqual({ kind: "settled", status: "failed" });
  });

  it("rejects when the send fails, leaving the row owed for the retry", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });
    deliveryRouter.sendToSession.mockRejectedValue(new Error("telegram down"));

    await expect(deliverToSession(deps, args)).rejects.toThrow("telegram down");
    expect(rows[0]).toMatchObject({ status: "owed" });
  });

  describe("through the Telegram adapter", () => {
    beforeEach(() => {
      resetGrammyMock();
    });

    /** `setup`'s row, sent by a real router over a real Telegram adapter. */
    async function telegramSetup() {
      const base = await setup({ part: "text", status: "owed" });
      const { adapter } = await createAdapter();
      const session = {
        id: "session-1",
        channelId: "tg-ch",
        platformAddress: "42",
        conversationId: "conv-1",
        status: "active" as const,
        receive: "routed" as const,
      };
      const deliveryRouter = createDeliveryRouter({
        runInTx: fakeRunInTx,
        adapters: new Map([["tg-ch", { adapter }]]),
        transportStore: mockTransportStore({ getSession: vi.fn().mockResolvedValue(session) }),
      });
      return { ...base, deps: { ...base.deps, deliveryRouter } };
    }

    const MEDIA_ONLY: DeliverToSessionArgs["reply"] = {
      text: "",
      newMessages: IMAGE_TURN.slice(0, 2),
    };

    it("fails a media-only attempt whose downloads all fail, and delivers on the next", async () => {
      const { deps, args, rows, download } = await telegramSetup();
      download.mockRejectedValueOnce(new Error("NoSuchKey"));

      await expect(deliverToSession(deps, { ...args, reply: MEDIA_ONLY })).rejects.toThrow();
      expect(rows[0]).toMatchObject({ status: "owed" });
      expect(mockBotApi.sendPhoto).not.toHaveBeenCalled();

      expect(await deliverToSession(deps, { ...args, reply: MEDIA_ONLY })).toEqual({
        kind: "delivered",
      });
      expect(rows[0]).toMatchObject({ status: "delivered" });
      expect(mockBotApi.sendMessage).not.toHaveBeenCalled();
      expect(mockBotApi.sendPhoto).toHaveBeenCalledTimes(1);
    });

    it("sends a reply's text when every download fails", async () => {
      const { deps, args, rows, download } = await telegramSetup();
      download.mockRejectedValue(new Error("NoSuchKey"));

      await deliverToSession(deps, { ...args, reply: { ...MEDIA_ONLY, text: "here" } });

      expect(rows[0]).toMatchObject({ status: "delivered" });
      expect(mockBotApi.sendMessage).toHaveBeenCalledTimes(1);
      expect(mockBotApi.sendPhoto).not.toHaveBeenCalled();
    });
  });
});
