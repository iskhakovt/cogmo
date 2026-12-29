import type { Transformer } from "grammy";

/**
 * Turns link previews off, while `off` answers yes, on the two Bot API calls
 * whose text Telegram previews. A bot's API config is shared by every sender,
 * so it covers replies, streamed edits, command answers and notices alike.
 */
export function linkPreviewGate(off: () => Promise<boolean>): Transformer {
  return async (prev, method, payload, signal) => {
    const previews = method === "sendMessage" || method === "editMessageText";
    if (!previews || !(await off())) return prev(method, payload, signal);
    return prev(method, { ...payload, link_preview_options: { is_disabled: true } }, signal);
  };
}
