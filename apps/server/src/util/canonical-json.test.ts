import { describe, expect, it } from "vitest";
import { canonicalJson, canonicalJsonAsSent } from "./canonical-json.js";

const UNENCODABLE = "�unencodable";

function nestObjects(depth: number): unknown {
  return Array.from({ length: depth }).reduce<unknown>((inner) => ({ inner }), {});
}

function nestArrays(depth: number): unknown {
  return Array.from({ length: depth }).reduce<unknown>((inner) => [inner], []);
}

describe("canonicalJson", () => {
  const shared = { x: 1 };
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = { back: cyclic };

  it.each([
    [
      "nested objects and arrays, keys sorted",
      { b: [3, { d: 1, c: [true, null] }], a: "s" },
      '{"a":"s","b":[3,{"c":[true,null],"d":1}]}',
    ],
    [
      "undefined and functions: dropped from objects, null in arrays",
      { a: undefined, b: [undefined, () => 1], c: null },
      '{"b":[null,null],"c":null}',
    ],
    // biome-ignore lint/suspicious/noSparseArray: a hole encodes as null
    ["a sparse array", [1, , 3], "[1,null,3]"],
    [
      "lone surrogates escaped, U+FFFD doubled, pairs kept",
      { "k\uD800": "v\uDC00x", "�": "�😀" },
      '{"k�d800":"v�dc00x","��":"��😀"}',
    ],
    [
      "non-finite numbers",
      { a: [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN], b: 1 },
      '{"a":[{"�non-finite":"Infinity"},{"�non-finite":"-Infinity"},{"�non-finite":"NaN"}],"b":1}',
    ],
    ["a cycle", cyclic, '{"a":1,"self":{"back":{"�circular":true}}}'],
    [
      "a shared reference that is not a cycle",
      { p: shared, q: [shared, shared] },
      '{"p":{"x":1},"q":[{"x":1},{"x":1}]}',
    ],
    ["a non-plain object with toJSON", { d: new Date(0) }, '{"d":"1970-01-01T00:00:00.000Z"}'],
    ["a non-plain object without toJSON", { m: new Map([[1, 2]]) }, '{"m":{}}'],
    [
      "a parsed __proto__ key",
      JSON.parse('{"z":1,"__proto__":{"a":1}}'),
      '{"__proto__":{"a":1},"z":1}',
    ],
    ["integer-like keys", { 10: 1, 9: 2, a: 3 }, '{"10":1,"9":2,"a":3}'],
    [
      "a null-prototype object",
      Object.assign(Object.create(null), { b: 1, a: 2 }),
      '{"a":2,"b":1}',
    ],
    ["a BigInt", { n: 1n }, UNENCODABLE],
    ["top-level undefined", undefined, UNENCODABLE],
  ])("encodes %s", (_, value, expected) => {
    expect(canonicalJson(value)).toBe(expected);
  });

  it("leaves toJSON output to canonicalize, unwalked", () => {
    class IllFormed {
      toJSON() {
        return { s: "\uD800" };
      }
    }

    expect(canonicalJson({ t: { toJSON: () => ({ s: "x" }) } })).toBe('{"t":{"s":"x"}}');
    expect(canonicalJson({ t: new IllFormed() })).toBe(UNENCODABLE);
  });

  it("reads an array as Array.prototype.map does: length once, absent indices as holes", () => {
    const shrinking = [1, 2, 3];
    Object.defineProperty(shrinking, 0, {
      get() {
        shrinking.length = 1;
        return "a";
      },
      configurable: true,
      enumerable: true,
    });
    const hiding = new Proxy([1, 2, 3], {
      has: (target, key) => key !== "1" && Reflect.has(target, key),
    });

    expect(canonicalJson(shrinking)).toBe('["a",null,null]');
    expect(canonicalJson(hiding)).toBe("[1,null,3]");
  });

  it("maps an array through its own map and species", () => {
    class Tagged extends Array<number> {
      toJSON() {
        return "tag";
      }
    }
    const tagged = new Tagged();
    tagged.push(1);

    expect(canonicalJson({ a: Object.assign([1], { map: () => [2] }) })).toBe('{"a":[2]}');
    expect(canonicalJson({ a: tagged })).toBe('{"a":"tag"}');
  });

  it("classifies each value once, even when its prototype answers differently per read", () => {
    let reads = 0;
    const shifty = new Proxy(
      { a: 1 },
      { getPrototypeOf: () => (reads++ === 0 ? Map.prototype : Object.prototype) },
    );

    expect(canonicalJson({ s: shifty })).toBe('{"s":{"a":1}}');
  });

  it("passes a revoked function proxy through without inspecting it", () => {
    const { proxy, revoke } = Proxy.revocable(() => 1, {});
    revoke();

    expect(canonicalJson({ f: proxy })).toBe("{}");
    expect(canonicalJson([proxy])).toBe("[null]");
  });

  it("builds output from own properties, whatever Array.prototype holds at an index", () => {
    const original = Object.getOwnPropertyDescriptor(Array.prototype, 1);
    try {
      Object.defineProperty(Array.prototype, 1, { get: () => "x", configurable: true });
      expect(canonicalJson([1, 2])).toBe("[1,2]");
      expect(canonicalJson({ a: 1, b: 2 })).toBe('{"a":1,"b":2}');

      Object.defineProperty(Array.prototype, 1, {
        value: ["b", 2],
        writable: true,
        configurable: true,
      });
      expect(canonicalJson({ a: 1 })).toBe('{"a":1}');
    } finally {
      if (original === undefined) Reflect.deleteProperty(Array.prototype, 1);
      else Object.defineProperty(Array.prototype, 1, original);
    }

    // Index 0 is the traversal stack's first slot. Encode under the getter,
    // assert once it is gone, since the assertions themselves use arrays.
    const first = Object.getOwnPropertyDescriptor(Array.prototype, 0);
    let encoded: string[];
    try {
      Object.defineProperty(Array.prototype, 0, { get: () => "x", configurable: true });
      encoded = [canonicalJson([1]), canonicalJson({ a: 1 })];
    } finally {
      if (first === undefined) Reflect.deleteProperty(Array.prototype, 0);
      else Object.defineProperty(Array.prototype, 0, first);
    }
    expect(encoded).toEqual(["[1]", '{"a":1}']);
  });

  it("encodes arrays nested 1,500 levels through their own map", () => {
    class Box extends Array<unknown> {}
    const deep = Array.from({ length: 1_500 }).reduce<unknown>((inner) => Box.of(inner), 1);

    expect(canonicalJson(deep)).toBe(`${"[".repeat(1_500)}1${"]".repeat(1_500)}`);
  });

  it.each([5_000, 50_000])("encodes objects and arrays nested %i levels deep", (depth) => {
    expect(canonicalJson(nestObjects(depth))).toBe(
      `${'{"inner":'.repeat(depth)}{}${"}".repeat(depth)}`,
    );
    expect(canonicalJson(nestArrays(depth))).toBe(
      `${"[".repeat(depth + 1)}${"]".repeat(depth + 1)}`,
    );
  });

  it("escapes, substitutes and detects cycles at the bottom of a deep nest", () => {
    const leaf: Record<string, unknown> = { s: "\uD800", n: Number.NaN };
    leaf.self = leaf;
    const deep = Array.from({ length: 50_000 }).reduce<unknown>((inner) => [inner], leaf);

    expect(canonicalJson(deep)).toBe(
      `${"[".repeat(50_000)}{"n":{"�non-finite":"NaN"},"s":"�d800","self":{"�circular":true}}${"]".repeat(50_000)}`,
    );
  });
});

describe("canonicalJsonAsSent", () => {
  it("encodes a non-finite number as the null JSON sends, where canonicalJson keeps it distinct", () => {
    const value = { a: [Number.POSITIVE_INFINITY, Number.NaN], b: 1 };

    expect(canonicalJsonAsSent(value)).toBe('{"a":[null,null],"b":1}');
    expect(canonicalJsonAsSent(value)).toBe(canonicalJsonAsSent(JSON.parse(JSON.stringify(value))));
    expect(canonicalJson(value)).not.toBe(canonicalJson({ a: [null, null], b: 1 }));
  });

  it("sorts keys and keeps a parsed __proto__ key, as canonicalJson does", () => {
    const parsed = JSON.parse('{"z":1,"__proto__":{"a":1}}');

    expect(canonicalJsonAsSent(parsed)).toBe('{"__proto__":{"a":1},"z":1}');
    expect(canonicalJsonAsSent(parsed)).toBe(canonicalJson(parsed));
  });
});
