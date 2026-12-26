import { describe, expect, it, vi } from "vitest";
import { linkPreviewGate } from "./link-previews.js";

/** What `gate` sends on for `method`, starting from `payload`. */
async function sent(off: boolean, method: "sendMessage" | "editMessageText" | "sendPhoto") {
  const prev = vi.fn().mockResolvedValue({ ok: true, result: true });
  await linkPreviewGate(async () => off)(prev, method, {
    chat_id: 1,
    text: "https://example.com",
    link_preview_options: { is_disabled: false },
  } as never);
  return prev.mock.calls;
}

describe("linkPreviewGate", () => {
  it.each(["sendMessage", "editMessageText"] as const)(
    "turns previews off on %s, over what the caller asked for",
    async (method) => {
      expect(await sent(true, method)).toEqual([
        [
          method,
          { chat_id: 1, text: "https://example.com", link_preview_options: { is_disabled: true } },
          undefined,
        ],
      ]);
    },
  );

  it("sends the payload on unchanged while previews are allowed", async () => {
    expect(await sent(false, "sendMessage")).toEqual([
      [
        "sendMessage",
        expect.objectContaining({ link_preview_options: { is_disabled: false } }),
        undefined,
      ],
    ]);
  });

  it("leaves other methods alone without asking", async () => {
    const off = vi.fn().mockResolvedValue(true);
    const prev = vi.fn().mockResolvedValue({ ok: true, result: [] });

    await linkPreviewGate(off)(prev, "getUpdates", { timeout: 30 });

    expect(prev).toHaveBeenCalledWith("getUpdates", { timeout: 30 }, undefined);
    expect(off).not.toHaveBeenCalled();
  });
});
