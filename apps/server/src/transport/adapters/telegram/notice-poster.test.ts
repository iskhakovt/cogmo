import { GrammyError, HttpError } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { postNotice } from "./notice-poster.js";

const action = (text: string) => ({ kind: "post_notice" as const, platformAddress: "42", text });

describe("postNotice", () => {
  it("posts the whole text, over as many messages as it takes", async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const text = "x".repeat(5_000);
    expect(await postNotice({ action: action(text), sendMessage })).toBe("posted");
    const parts = sendMessage.mock.calls.map(([, part]) => String(part));
    expect(parts.join("")).toBe(text);
    expect(parts.every((part) => part.length <= 4096)).toBe(true);
  });

  const refusal = (error_code: number) =>
    new GrammyError(
      "refused",
      { ok: false, error_code, description: "refused" },
      "sendMessage",
      {},
    );

  it.each([
    ["Telegram refused it", refusal(403), "post_failed"],
    ["Telegram broke down over it", refusal(502), "post_unknown"],
    ["the answer was lost", new HttpError("lost", new Error("reset")), "post_unknown"],
  ])("when %s", async (_case, error, outcome) => {
    const sendMessage = vi.fn().mockRejectedValue(error);
    expect(await postNotice({ action: action("hello"), sendMessage })).toBe(outcome);
  });

  it("doesn't know of a text whose later part was refused, since the chat has the first", async () => {
    const sendMessage = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(refusal(429));
    const text = "x".repeat(5_000);
    expect(await postNotice({ action: action(text), sendMessage })).toBe("post_unknown");
  });
});
