import { UuidSchema } from "../util/uuid.js";

/**
 * How much of the definition's hash a button carries: all that fits Telegram's
 * 64 bytes beside the pin's id. The server writes both definitions, so this has
 * to be too long for it to find two that share it.
 */
const REVISION_BYTES = 20;

const CODE = /^mcp:([0-9a-f]{32}):([A-Za-z0-9_-]{27})$/;

/** What the Approve button under a tool's change hands back: the tool, and the definition it showed. */
export function toolCode(args: { pinId: string; schemaHash: string }): string {
  const revision = Buffer.from(args.schemaHash, "hex")
    .subarray(0, REVISION_BYTES)
    .toString("base64url");
  return `mcp:${args.pinId.replaceAll("-", "")}:${revision}`;
}

export interface ToolTap {
  pinId: string;
  /** The start of the hash of the definition the message showed. */
  revision: string;
}

/** Null for a code that isn't such a button's. */
export function parseToolCode(code: string): ToolTap | null {
  const [, pin, revision] = CODE.exec(code) ?? [];
  if (pin === undefined || revision === undefined) return null;
  const pinId = UuidSchema.safeParse(pin.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-"));
  if (!pinId.success) return null;
  return { pinId: pinId.data, revision: Buffer.from(revision, "base64url").toString("hex") };
}
