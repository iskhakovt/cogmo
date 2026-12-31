import { describe, expect, it } from "vitest";
import { expectDefined } from "../test/assertions.js";
import { buildMcpToolKeyboard, parseMcpToolTap } from "./tool-keyboard.js";

const PIN = "019d0000-0000-7000-8000-000000000060";
const HASH = "0123456789abcdef".repeat(4);

describe("the changed-tool keyboard", () => {
  it("carries the pin and 160 bits of the definition's hash within Telegram's 64 bytes", () => {
    const { inline_keyboard } = buildMcpToolKeyboard({ pinId: PIN, schemaHash: HASH });
    const { callback_data } = expectDefined(inline_keyboard[0]?.[0], "button");

    expect(Buffer.byteLength(callback_data)).toBeLessThanOrEqual(64);
    expect(parseMcpToolTap(callback_data)).toEqual({ pinId: PIN, revision: HASH.slice(0, 40) });
  });

  it.each(["mcp:x:y", `mcp:${PIN}:abc`, "skill:x:approve"])("doesn't read %s", (data) => {
    expect(parseMcpToolTap(data)).toBeNull();
  });
});
