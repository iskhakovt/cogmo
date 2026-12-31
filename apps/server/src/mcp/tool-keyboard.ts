import { UuidSchema } from "../util/uuid.js";

/** The Approve button under what changed in a tool's definition. */

/** Mutable arrays match grammY's Bot API types. */
export interface McpToolInlineKeyboardMarkup {
  inline_keyboard: { text: string; callback_data: string }[][];
}

export interface McpToolTap {
  pinId: string;
  /** The start of the hash of the definition the message showed. */
  revision: string;
}

/**
 * How much of the hash a button carries: all that fits Telegram's 64 bytes
 * beside the pin's id. The server writes both definitions, so this has to be
 * too long for it to find two that share it.
 */
const REVISION_BYTES = 20;

export function buildMcpToolKeyboard(args: {
  pinId: string;
  schemaHash: string;
}): McpToolInlineKeyboardMarkup {
  const pin = args.pinId.replaceAll("-", "");
  const revision = Buffer.from(args.schemaHash, "hex")
    .subarray(0, REVISION_BYTES)
    .toString("base64url");
  return {
    inline_keyboard: [
      [{ text: "✅ Approve this version", callback_data: `mcp:${pin}:${revision}` }],
    ],
  };
}

/** Regex for grammY's `bot.callbackQuery(REGEX, ...)` registration. */
export const MCP_TOOL_CALLBACK_REGEX = /^mcp:([0-9a-f]{32}):([A-Za-z0-9_-]{27})$/;

/** Null for data that isn't such a button's. */
export function parseMcpToolTap(data: string): McpToolTap | null {
  const [, pin, revision] = MCP_TOOL_CALLBACK_REGEX.exec(data) ?? [];
  if (pin === undefined || revision === undefined) return null;
  const pinId = UuidSchema.safeParse(pin.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-"));
  if (!pinId.success) return null;
  return { pinId: pinId.data, revision: Buffer.from(revision, "base64url").toString("hex") };
}
