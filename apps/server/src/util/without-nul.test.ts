import { describe, expect, it } from "vitest";
import { expectOk } from "../test/assertions.js";
import { hasNul, textWithoutNul, withoutNul } from "./without-nul.js";

/** `{ a: { a: … leaf } }`, `depth` objects deep. */
function nested(depth: number, leaf: unknown): unknown {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}

/** The leaf at the bottom of {@link nested}. */
function leafOf(value: unknown): unknown {
  let at = value;
  while (typeof at === "object" && at !== null && "a" in at) at = at.a;
  return at;
}

describe("textWithoutNul", () => {
  it("replaces every NUL with U+FFFD and returns text with none unchanged", () => {
    expect(textWithoutNul("a\u0000b\u0000")).toBe("a\uFFFDb\uFFFD");
    expect(textWithoutNul("\\u0000 spelled out")).toBe("\\u0000 spelled out");
    expect(hasNul("a\u0000")).toBe(true);
    expect(hasNul("a")).toBe(false);
  });
});

describe("withoutNul", () => {
  it("replaces a NUL in string values at any depth", () => {
    expect(expectOk(withoutNul([{ k: { nested: ["ok", "a\u0000b"] } }, "\u0000"]))).toEqual([
      { k: { nested: ["ok", "a\uFFFDb"] } },
      "\uFFFD",
    ]);
  });

  it("refuses a NUL in an object key at any depth, since a replaced key can collide", () => {
    expect(withoutNul({ "a\uFFFD": 1, "a\u0000": 2 })._unsafeUnwrapErr()).toEqual({
      kind: "nul_in_key",
    });
    expect(withoutNul([{ ok: { "k\u0000": "v" } }]).isErr()).toBe(true);
  });

  it("returns a value with no NUL as the same reference", () => {
    const value = { a: [{ b: "text", c: 1 }], d: null, e: "\\u0000 spelled out" };
    expect(expectOk(withoutNul(value))).toBe(value);
  });

  it("copies a value with a NUL, leaving the input as it was", () => {
    const value = { untouched: { b: "text" }, changed: ["a\u0000"] };
    const result = expectOk(withoutNul(value));
    expect(result).toEqual({ untouched: { b: "text" }, changed: ["a\uFFFD"] });
    expect(value.changed).toEqual(["a\u0000"]);
  });

  it("keeps an own __proto__ key as a property", () => {
    const value: unknown = JSON.parse('{"__proto__": {"x": "a\\u0000"}}');
    const result = expectOk(withoutNul(value));
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(JSON.stringify(result)).toBe('{"__proto__":{"x":"a\uFFFD"}}');
  });

  it("walks a value nested 100,000 deep without throwing", () => {
    const clean = nested(100_000, "leaf");
    expect(expectOk(withoutNul(clean))).toBe(clean);
    expect(leafOf(expectOk(withoutNul(nested(100_000, "a\u0000"))))).toBe("a\uFFFD");
  });

  it("leaves class instances alone", () => {
    const at = new Date(0);
    expect(expectOk(withoutNul({ at })).at).toBe(at);
  });
});
