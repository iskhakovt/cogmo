import { describe, expect, it } from "vitest";
import { withoutNul } from "./without-nul.js";

describe("withoutNul", () => {
  it("replaces a NUL in a string with U+FFFD", () => {
    expect(withoutNul("a\u0000b\u0000")).toBe("a\uFFFDb\uFFFD");
  });

  it("replaces a NUL at any depth, keys included", () => {
    expect(withoutNul([{ "k\u0000": { nested: ["ok", "a\u0000b"] } }, "\u0000"])).toEqual([
      { "k\uFFFD": { nested: ["ok", "a\uFFFDb"] } },
      "\uFFFD",
    ]);
  });

  it("returns a value with no NUL as the same reference", () => {
    const value = { a: [{ b: "text", c: 1 }], d: null, e: "\\u0000 spelled out" };
    expect(withoutNul(value)).toBe(value);
  });

  it("copies only the containers on a replacement's path", () => {
    const untouched = { b: "text" };
    const value = { untouched, changed: ["a\u0000"] };
    const result = withoutNul(value);
    expect(result).not.toBe(value);
    expect(result.untouched).toBe(untouched);
    expect(value.changed).toEqual(["a\u0000"]);
  });

  it("leaves class instances alone", () => {
    const at = new Date(0);
    expect(withoutNul({ at }).at).toBe(at);
  });
});
