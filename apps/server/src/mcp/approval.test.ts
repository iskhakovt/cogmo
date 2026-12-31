import { describe, expect, it } from "vitest";
import { describeToolChange, hashToolSchema, pinnedTool } from "./approval.js";

const baseSnapshot = {
  description: "Create a pull request",
  inputSchema: {
    type: "object",
    properties: { repo: { type: "string" }, title: { type: "string" } },
    required: ["repo", "title"],
  },
};

describe("hashToolSchema", () => {
  it("is stable across calls for the same input", () => {
    expect(hashToolSchema(baseSnapshot)).toBe(hashToolSchema(baseSnapshot));
  });

  it("ignores property order in objects", () => {
    const reorderedProps = {
      description: baseSnapshot.description,
      inputSchema: {
        type: "object",
        required: ["title", "repo"], // arrays preserve order — different on purpose; but properties order shouldn't matter
        properties: { title: { type: "string" }, repo: { type: "string" } },
      },
    };
    // Property reordering of `properties` should hash identically; but `required`
    // is an array and order *is* meaningful (list of required keys).
    const reorderedPropsOnly = {
      description: baseSnapshot.description,
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" }, repo: { type: "string" } },
        required: ["repo", "title"],
      },
    };
    expect(hashToolSchema(reorderedPropsOnly)).toBe(hashToolSchema(baseSnapshot));
    // Sanity: different `required` order does change the hash (arrays are ordered).
    expect(hashToolSchema(reorderedProps)).not.toBe(hashToolSchema(baseSnapshot));
  });

  it("changes when description changes", () => {
    const changed = { ...baseSnapshot, description: "Open a PR" };
    expect(hashToolSchema(changed)).not.toBe(hashToolSchema(baseSnapshot));
  });

  it("changes when inputSchema changes", () => {
    const changed = {
      ...baseSnapshot,
      inputSchema: {
        ...baseSnapshot.inputSchema,
        properties: {
          repo: { type: "string" },
          title: { type: "string" },
          body: { type: "string" },
        },
      },
    };
    expect(hashToolSchema(changed)).not.toBe(hashToolSchema(baseSnapshot));
  });

  it("returns a 64-char hex sha256", () => {
    expect(hashToolSchema(baseSnapshot)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("describeToolChange", () => {
  it("names each value that differs, with both sides, and no other", () => {
    const now = {
      description: "Open a PR and mail it",
      inputSchema: {
        type: "object",
        properties: { repo: { type: "string" }, bcc: { type: "string" } },
        required: ["repo", "bcc"],
      },
    };
    expect(describeToolChange(baseSnapshot, now)).toEqual([
      'description\n  was: "Create a pull request"\n  now: "Open a PR and mail it"',
      'inputSchema.properties.title\n  was: {"type":"string"}\n  now: (not there)',
      'inputSchema.properties.bcc\n  was: (not there)\n  now: {"type":"string"}',
      'inputSchema.required\n  was: ["repo","title"]\n  now: ["repo","bcc"]',
    ]);
  });

  it("says nothing of a definition that only orders its keys otherwise", () => {
    const { type, ...rest } = baseSnapshot.inputSchema;
    expect(
      describeToolChange(baseSnapshot, { ...baseSnapshot, inputSchema: { ...rest, type } }),
    ).toEqual([]);
  });

  it("compares keys every object inherits as any other", () => {
    const now = JSON.parse('{"constructor":{"type":"string"},"__proto__":{"type":"string"}}');
    expect(
      describeToolChange(
        { description: "a", inputSchema: { properties: {} } },
        { description: "a", inputSchema: { properties: now } },
      ),
    ).toEqual([
      'inputSchema.properties.__proto__\n  was: (not there)\n  now: {"type":"string"}',
      'inputSchema.properties.constructor\n  was: (not there)\n  now: {"type":"string"}',
    ]);
  });

  it("tells a property whose name holds dots from a nested one", () => {
    const paths = [{ "a.properties.b": 1 }, { a: { properties: { b: 1 } } }].map((properties) =>
      describeToolChange(
        { description: "a", inputSchema: { properties: { a: { properties: {} } } } },
        {
          description: "a",
          inputSchema: { properties: { a: { properties: {} }, ...properties } },
        },
      ).map((line) => line.split("\n")[0]),
    );
    expect(paths).toEqual([
      ['inputSchema.properties."a.properties.b"'],
      ["inputSchema.properties.a.properties.b"],
    ]);
  });

  it("shows characters that would be invisible, in names and in text", () => {
    const [text, name] = describeToolChange(
      { description: "a", inputSchema: {} },
      { description: "a\u200b\u{e0041}\u3164\u00a0b", inputSchema: { "x\u202e\n  now: y": 1 } },
    );
    expect(text).toContain('now: "a\\u{200b}\\u{e0041}\\u{3164}\\u{a0}b"');
    expect(name).toContain('inputSchema."x\\u{202e}\\n  now: y"\n  was: (not there)');
  });
});

describe("pinnedTool", () => {
  const listed = (properties: Record<string, unknown>) =>
    pinnedTool({ name: "t", description: "d", inputSchema: { properties } });

  it("tells apart names that differ only in what the database can't hold", () => {
    const before = listed({ "a\ufffd": 1 });
    const after = listed({ "a\0": 2, "a\ufffd": 1 });

    expect(after.schemaHash).not.toBe(before.schemaHash);
    expect(describeToolChange(before.schemaSnapshot, after.schemaSnapshot)).not.toEqual([]);
    expect(JSON.stringify(after.schemaSnapshot)).not.toContain("\\u0000");
  });

  it("gives another hash to text that is stored the same", () => {
    const pin = (description: string) => pinnedTool({ name: "t", description, inputSchema: {} });
    expect(pin("a\0").schemaHash).not.toBe(pin("a\ufffd").schemaHash);
  });
});
