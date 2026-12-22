import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import {
  FAKE_TX,
  fakeReplyDeliveries,
  fakeRunInTx,
  mockVoiceBundle,
} from "../../test/factories.js";
import type { ReplyDeliveryPart } from "../../transport/store/schema.js";
import {
  type DeliverToSessionArgs,
  type DeliverToSessionDeps,
  deliverToSession,
} from "./deliver-to-session.js";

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

/** The context every reply part is sent with: the reply message its rows carry. */
const REPLY_CONTEXT = { messageId: "reply-1" };
/** Two images, then a document: positions 0 and 1 are the images, 2 the document. */
const MIXED_TURN: Message[] = [
  {
    role: "assistant",
    content: [
      { type: "tool_use", id: "d1", name: "send_document", input: {} },
      { type: "tool_use", id: "i1", name: "generate_image", input: {} },
      { type: "tool_use", id: "i2", name: "generate_image", input: {} },
    ],
  },
  {
    role: "user",
    content: [
      {
        type: "tool_result",
        toolUseId: "d1",
        content: JSON.stringify({
          path: "generated/report.pdf",
          mediaType: "application/pdf",
          name: "report.pdf",
        }),
      },
      {
        type: "tool_result",
        toolUseId: "i1",
        content: JSON.stringify({ path: "generated/one.png", mediaType: "image/png" }),
      },
      {
        type: "tool_result",
        toolUseId: "i2",
        content: JSON.stringify({ path: "generated/two.png", mediaType: "image/png" }),
      },
    ],
  },
  { role: "assistant", content: [{ type: "text", text: "done" }] },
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
    streams: [],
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

    expect(outcome).toEqual(ok({ kind: "delivered" }));
    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      {
        kind: "text",
        content: "here",
        images: [
          { data: Buffer.from("generated/a.png"), mediaType: "image/png", path: "generated/a.png" },
        ],
      },
      REPLY_CONTEXT,
    );
    expect(rows[0]).toMatchObject({ status: "delivered", reason: null });
  });

  it("sends a stream session only the media its stream didn't already send", async () => {
    const { deps, args, deliveryRouter, download } = await setup({ part: "text", status: "owed" });

    await deliverToSession(deps, {
      ...args,
      reply: { text: "here", newMessages: IMAGE_TURN },
      // Position 1: the turn's second image.
      streams: [{ sessionId: "session-1", textCovered: false, mediaSent: [1] }],
    });

    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      {
        kind: "text",
        content: "here",
        images: [
          { data: Buffer.from("generated/a.png"), mediaType: "image/png", path: "generated/a.png" },
        ],
      },
      REPLY_CONTEXT,
    );
    expect(download).toHaveBeenCalledExactlyOnceWith("generated/a.png");
  });

  it("settles a row whose session refuses the part as skipped (refused)", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });
    deliveryRouter.sendToSession.mockResolvedValue(err({ kind: "refused" }));

    expect(await deliverToSession(deps, args)).toEqual(ok({ kind: "skipped", reason: "refused" }));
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

    expect(outcome).toEqual(ok({ kind: "delivered" }));
    expect(tts).toHaveBeenCalledWith({
      text: "hello",
      voice: "alloy",
      model: "gpt-4o-mini-tts",
      format: "ogg",
    });
    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      { kind: "voice", audio: { audio, mediaType: "audio/ogg" } },
      REPLY_CONTEXT,
    );
    expect(rows[0]).toMatchObject({ status: "delivered" });
  });

  it("refuses a voice row with no TTS provider, sending nothing", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "voice", status: "owed" });

    expect(await deliverToSession(deps, { ...args, voiceBundle: undefined })).toEqual(
      ok({ kind: "skipped", reason: "refused" }),
    );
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

    expect(outcome).toEqual(ok({ kind: "skipped", reason: "refused" }));
    expect(tts).not.toHaveBeenCalled();
    // A note, not the reply: no delivery context, so a Direct client reads it as a notice.
    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      { kind: "text", content: expect.stringContaining("too long for voice") },
      null,
    );
    expect(rows[0]).toMatchObject({ status: "skipped", reason: "refused" });
  });

  it("still settles an over-cap voice row when its note fails", async () => {
    const { deps, args, rows, deliveryRouter, getVoiceMaxReplyChars } = await setup({
      part: "voice",
      status: "owed",
    });
    getVoiceMaxReplyChars.mockResolvedValue(3);
    deliveryRouter.sendToSession.mockRejectedValue(new Error("rate limited"));

    expect(await deliverToSession(deps, args)).toEqual(ok({ kind: "skipped", reason: "refused" }));
    expect(rows[0]).toMatchObject({ status: "skipped", reason: "refused" });
  });

  it("logs a failed note's statement error as its SQLSTATE, not the parameters it quotes", async () => {
    const { deps, args, deliveryRouter, getVoiceMaxReplyChars } = await setup({
      part: "voice",
      status: "owed",
    });
    getVoiceMaxReplyChars.mockResolvedValue(3);
    class PostgresError extends Error {}
    deliveryRouter.sendToSession.mockRejectedValue(
      Object.assign(new Error("Failed query: insert\nparams: secret notice text,client/main"), {
        query: "insert",
        params: ["secret notice text", "client/main"],
        cause: Object.assign(new PostgresError("deadlock"), { code: "40P01" }),
      }),
    );
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);

    await deliverToSession(deps, args);

    expect(warn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ name: "Error", code: "40P01" }) },
      "voice over-cap note failed; the text reply stands",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret notice text");
    warn.mockRestore();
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
    expect(deliveryRouter.sendToSession).toHaveBeenCalledWith(
      "session-1",
      { kind: "text", content: expect.stringContaining("too long for voice") },
      null,
    );
  });

  it("sends nothing for a row already settled, and returns its status", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });
    const first = rows[0];
    if (first !== undefined) first.status = "delivered";

    expect(await deliverToSession(deps, args)).toEqual(
      ok({ kind: "settled", status: "delivered" }),
    );
    expect(deliveryRouter.sendToSession).not.toHaveBeenCalled();
  });

  it("sends nothing for a streamed row", async () => {
    const { deps, args, deliveryRouter } = await setup({ part: "text", status: "streamed" });

    expect(await deliverToSession(deps, args)).toEqual(ok({ kind: "settled", status: "streamed" }));
    expect(deliveryRouter.sendToSession).not.toHaveBeenCalled();
  });

  it("returns gone for a row that no longer exists", async () => {
    const { deps, args, deliveryRouter } = await setup({ part: "text", status: "owed" });

    expect(await deliverToSession(deps, { ...args, deliveryId: "delivery-9" })).toEqual(
      ok({ kind: "gone" }),
    );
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

    expect(await deliverToSession(deps, args)).toEqual(ok({ kind: "settled", status: "failed" }));
  });

  it("rejects when the send fails, leaving the row owed for the retry", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });
    deliveryRouter.sendToSession.mockRejectedValue(new Error("telegram down"));

    await expect(deliverToSession(deps, args)).rejects.toThrow("telegram down");
    expect(rows[0]).toMatchObject({ status: "owed" });
  });

  it("returns nothing_to_send when every outstanding download failed, leaving the row owed", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });
    deliveryRouter.sendToSession.mockResolvedValueOnce(err({ kind: "nothing_to_send" }));
    // `missing.png` is the one medium outstanding, and its download fails.
    const missingOnly = { text: "", newMessages: IMAGE_TURN.slice(2, 4) };

    expect(await deliverToSession(deps, { ...args, reply: missingOnly })).toEqual(
      err({ kind: "nothing_to_send" }),
    );
    expect(rows[0]).toMatchObject({ status: "owed" });

    expect(await deliverToSession(deps, { ...args, reply: missingOnly })).toEqual(
      ok({ kind: "delivered" }),
    );
    expect(rows[0]).toMatchObject({ status: "delivered" });
  });

  it("settles a row skipped (no_text) when its text renders to nothing and no medium is outstanding", async () => {
    const { deps, args, rows, deliveryRouter } = await setup({ part: "text", status: "owed" });
    deliveryRouter.sendToSession.mockResolvedValue(err({ kind: "nothing_to_send" }));

    expect(
      await deliverToSession(deps, { ...args, reply: { text: "  ", newMessages: [] } }),
    ).toEqual(ok({ kind: "skipped", reason: "no_text" }));
    expect(rows[0]).toMatchObject({ status: "skipped", reason: "no_text" });
  });

  it("sends a covered session only the media its handle didn't report, not the text it streamed", async () => {
    const { deps, args, deliveryRouter } = await setup({ part: "text", status: "owed" });

    await deliverToSession(deps, {
      ...args,
      reply: { text: "here", newMessages: IMAGE_TURN.slice(0, 2) },
      streams: [{ sessionId: "session-1", textCovered: true, mediaSent: [] }],
    });

    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      {
        kind: "text",
        content: "",
        images: [
          { data: Buffer.from("generated/a.png"), mediaType: "image/png", path: "generated/a.png" },
        ],
      },
      REPLY_CONTEXT,
    );
  });

  it("sends a covered session that owes media only the media at the positions its handle didn't send", async () => {
    const { deps, args, rows, deliveryRouter, download } = await setup({
      part: "text",
      status: "owed",
    });

    const outcome = await deliverToSession(deps, {
      ...args,
      reply: { text: "done", newMessages: MIXED_TURN },
      // The handle sent the first image and the document.
      streams: [{ sessionId: "session-1", textCovered: true, mediaSent: [0, 2] }],
    });

    expect(outcome).toEqual(ok({ kind: "delivered" }));
    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      {
        kind: "text",
        content: "",
        images: [
          {
            data: Buffer.from("generated/two.png"),
            mediaType: "image/png",
            path: "generated/two.png",
          },
        ],
      },
      REPLY_CONTEXT,
    );
    expect(download).toHaveBeenCalledExactlyOnceWith("generated/two.png");
    expect(rows[0]).toMatchObject({ status: "delivered" });
  });

  it("sends a session the stream didn't reach the text and every medium", async () => {
    const { deps, args, deliveryRouter } = await setup({ part: "text", status: "owed" });

    await deliverToSession(deps, {
      ...args,
      reply: { text: "done", newMessages: MIXED_TURN },
      // Another session's stream covered it and sent every medium.
      streams: [{ sessionId: "session-2", textCovered: true, mediaSent: [0, 1, 2] }],
    });

    expect(deliveryRouter.sendToSession).toHaveBeenCalledExactlyOnceWith(
      "session-1",
      {
        kind: "text",
        content: "done",
        images: [
          {
            data: Buffer.from("generated/one.png"),
            mediaType: "image/png",
            path: "generated/one.png",
          },
          {
            data: Buffer.from("generated/two.png"),
            mediaType: "image/png",
            path: "generated/two.png",
          },
        ],
        documents: [
          {
            data: Buffer.from("generated/report.pdf"),
            mediaType: "application/pdf",
            name: "report.pdf",
          },
        ],
      },
      REPLY_CONTEXT,
    );
  });
});
