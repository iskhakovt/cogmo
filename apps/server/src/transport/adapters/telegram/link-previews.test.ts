import { describe, expect, it, vi } from "vitest";
import { linkPreviewGate } from "./link-previews.js";

const MESSAGE = { chat_id: 1, text: "https://example.com" };
const PREVIEWED = { link_preview_options: { is_disabled: false } };
const UNPREVIEWED = { link_preview_options: { is_disabled: true } };

function gate(opts: { off: boolean }) {
  const prev = vi.fn().mockResolvedValue({ ok: true, result: true });
  return { prev, transform: linkPreviewGate(async () => opts.off) };
}

describe("linkPreviewGate", () => {
  it("turns previews off on a message, over what the caller asked for", async () => {
    const { prev, transform } = gate({ off: true });

    await transform(prev, "sendMessage", { ...MESSAGE, ...PREVIEWED });

    expect(prev.mock.calls).toEqual([["sendMessage", { ...MESSAGE, ...UNPREVIEWED }, undefined]]);
  });

  it("turns them off on an edit, keeping which message it edits", async () => {
    const { prev, transform } = gate({ off: true });

    await transform(prev, "editMessageText", { ...MESSAGE, message_id: 7 });

    expect(prev.mock.calls).toEqual([
      ["editMessageText", { ...MESSAGE, message_id: 7, ...UNPREVIEWED }, undefined],
    ]);
  });

  it("sends the payload on unchanged while previews are allowed", async () => {
    const { prev, transform } = gate({ off: false });

    await transform(prev, "sendMessage", { ...MESSAGE, ...PREVIEWED });

    expect(prev.mock.calls).toEqual([["sendMessage", { ...MESSAGE, ...PREVIEWED }, undefined]]);
  });

  it("leaves other methods alone without asking", async () => {
    const off = vi.fn().mockResolvedValue(true);
    const prev = vi.fn().mockResolvedValue({ ok: true, result: [] });

    await linkPreviewGate(off)(prev, "getUpdates", { timeout: 30 });

    expect(prev).toHaveBeenCalledWith("getUpdates", { timeout: 30 }, undefined);
    expect(off).not.toHaveBeenCalled();
  });
});
