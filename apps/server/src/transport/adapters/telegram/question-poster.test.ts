import { GrammyError } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectDefined } from "../../../test/assertions.js";
import { captureLogLines } from "../../../test/telegram/harness.js";
import type { ChannelAction } from "../../types.js";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "./message-limit.js";
import { postQuestionMessage } from "./question-poster.js";

const ask = (text: string): Extract<ChannelAction, { kind: "post_question" }> => ({
  kind: "post_question",
  platformAddress: "42",
  listedIn: null,
  question: {
    text,
    buttons: [
      { label: "✅ Approve", code: "pipe3:run-1:approve" },
      { label: "❌ Cancel", code: "pipe3:run-1:cancel" },
    ],
  },
});
const KEYBOARD = {
  reply_markup: {
    inline_keyboard: [
      [
        { text: "✅ Approve", callback_data: "pipe3:run-1:approve" },
        { text: "❌ Cancel", callback_data: "pipe3:run-1:cancel" },
      ],
    ],
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("postQuestionMessage", () => {
  it("posts a short question and its buttons in one message", async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    expect(await postQuestionMessage({ action: ask("A plan.\n\nGo?"), sendMessage })).toBe(
      "posted",
    );
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(42, "A plan.\n\nGo?", KEYBOARD);
  });

  it("posts all of a long question, the buttons under the last message only", async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const text = `1. ${"x".repeat(9_000)}END`;

    await postQuestionMessage({ action: ask(text), sendMessage });

    const sent = sendMessage.mock.calls;
    expect(sent.map(([, part]) => part).join("")).toBe(text);
    expect(sent.every(([, part]) => part.length <= TELEGRAM_MAX_MESSAGE_LENGTH)).toBe(true);
    expect(sent.slice(0, -1).every(([, , opts]) => opts === undefined)).toBe(true);
    expect(expectDefined(sent.at(-1), "last")[2]).toEqual(KEYBOARD);
  });

  it("offers no button when a part of the text wasn't sent", async () => {
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("network"));
    expect(await postQuestionMessage({ action: ask("x".repeat(9_000)), sendMessage })).toBe(
      "post_failed",
    );
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it("logs a failed send's name and code, and none of the message it carried", async () => {
    const lines = captureLogLines();
    const refusal = new GrammyError(
      "Call to 'sendMessage' failed!",
      { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
      "sendMessage",
      { chat_id: 42, text: "PLANTED-TEXT", reply_markup: {} },
    );

    await postQuestionMessage({
      action: ask("PLANTED-TEXT"),
      sendMessage: vi.fn().mockRejectedValue(refusal),
    });

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      err: { name: "GrammyError", code: 403 },
      code: "pipe3:run-1:approve",
    });
    expect(lines[0]).not.toContain("PLANTED-TEXT");
  });
});
