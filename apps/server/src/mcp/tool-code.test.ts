import { expect, it } from "vitest";
import { parseToolCode, toolCode } from "./tool-code.js";

const PIN = "019d0000-0000-7000-8000-000000000060";
const HASH = "0123456789abcdef".repeat(4);

// Written out: buttons of release 4.2.0 and before carry these bytes.
const CODE = "mcp:019d0000000070008000000000000060:ASNFZ4mrze8BI0VniavN7wEjRWc";

it("carries the pin and 160 bits of the definition's hash within Telegram's 64 bytes", () => {
  expect(toolCode({ pinId: PIN, schemaHash: HASH })).toBe(CODE);
  expect(Buffer.byteLength(CODE)).toBeLessThanOrEqual(64);
  expect(parseToolCode(CODE)).toEqual({ pinId: PIN, revision: HASH.slice(0, 40) });
});

it.each(["mcp:x:y", `mcp:${PIN}:abc`, `${CODE}x`, "skill:x:approve"])("doesn't read %s", (code) => {
  expect(parseToolCode(code)).toBeNull();
});
