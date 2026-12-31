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

  it("answers post_failed when a send fails", async () => {
    const sendMessage = vi.fn().mockRejectedValue(new Error("network"));
    expect(await postNotice({ action: action("hello"), sendMessage })).toBe("post_failed");
  });
});
