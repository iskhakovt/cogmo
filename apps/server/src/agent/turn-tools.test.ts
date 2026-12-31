import { ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { expectDefined } from "../test/assertions.js";
import type { Service } from "./service.js";
import { defineTool, ToolRegistry, type ToolSpec } from "./tools.js";
import { bindFrozenTools, freezeToolTable } from "./turn-tools.js";

const service = mock<Service>();

function registryOf(...specs: ToolSpec[]): ToolRegistry {
  const registry = new ToolRegistry();
  for (const spec of specs) registry.register(spec);
  return registry;
}

const generateImage = defineTool({
  retry: "safe",
  requires: "any_turn",
  name: "generate_image",
  description: "Generate an image",
  schema: z.object({ prompt: z.string(), model: z.string().optional() }),
  parallelSafe: true,
  sideEffectful: true,
  invocationBudget: 2,
  handler: async ({ prompt }) => ok(`image of ${prompt}`),
});

const echo: ToolSpec = {
  name: "echo",
  retry: "once",
  requires: "any_turn",
  description: "echo a number",
  inputSchema: { type: "object", properties: { n: { type: "number" } } },
  handler: async (input) => ok(`echoed ${JSON.stringify(input)}`),
};

describe("freezeToolTable", () => {
  it("keeps each spec's definition and dispatch policy as JSON text, and nothing callable", () => {
    const table = freezeToolTable(registryOf(generateImage, echo));

    expect(JSON.parse(table)).toEqual([
      {
        name: "generate_image",
        description: "Generate an image",
        inputSchema: generateImage.inputSchema,
        parallelSafe: true,
        sideEffectful: true,
        invocationBudget: 2,
        retry: "safe",
        source: "cogmo",
      },
      {
        name: "echo",
        description: "echo a number",
        inputSchema: echo.inputSchema,
        retry: "once",
        source: "cogmo",
      },
    ]);
  });
});

describe("bindFrozenTools", () => {
  it("serializes the same definitions, byte for byte, as the registry it froze", () => {
    const live = registryOf(generateImage, echo);

    const bound = bindFrozenTools(freezeToolTable(live), live);

    expect(JSON.stringify(bound.definitions())).toBe(JSON.stringify(live.definitions()));
  });

  it("binds each frozen retry class, and a spec frozen without one as once", () => {
    const frozen = freezeToolTable(registryOf(generateImage));
    // A table frozen before the class existed.
    const withoutRetry = frozen.replace(',"retry":"safe"', "");
    expect(withoutRetry).not.toContain("retry");

    const bound = bindFrozenTools(withoutRetry, registryOf(generateImage));

    expect(bound.get("generate_image")?.retry).toBe("once");
    expect(bindFrozenTools(frozen, registryOf(generateImage)).get("generate_image")?.retry).toBe(
      "safe",
    );
    expect(JSON.stringify(bound.definitions())).toBe(
      JSON.stringify(registryOf(generateImage).definitions()),
    );
  });

  it("takes whose turn may call a tool from the live spec, any turn's when there is none", () => {
    const frozen = freezeToolTable(registryOf(generateImage, echo));

    const bound = bindFrozenTools(frozen, registryOf({ ...generateImage, requires: "user_turn" }));

    expect(bound.get("generate_image")?.requires).toBe("user_turn");
    expect(bound.get("echo")?.requires).toBe("any_turn");
  });

  it("doesn't run a tool that may run once under a frozen class that repeats it", async () => {
    const skill: ToolSpec = { ...echo, retry: "safe" };
    const handler = vi.fn(echo.handler);

    const bound = bindFrozenTools(
      freezeToolTable(registryOf(skill)),
      registryOf({ ...echo, handler }),
    );
    const result = await expectDefined(bound.get("echo"), "echo").handler({ n: 1 }, service);

    expect(result.isErr()).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });

  it("doesn't run a skill that has taken a frozen built-in's name", async () => {
    const handler = vi.fn(async () => ok("ran"));
    const bound = bindFrozenTools(
      freezeToolTable(registryOf(echo)),
      registryOf({ ...echo, source: "skill", handler }),
    );
    expect((await expectDefined(bound.get("echo"), "echo").handler({}, service)).isErr()).toBe(
      true,
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it("lets no skill stand in for a built-in in a table frozen without sources", async () => {
    const table = freezeToolTable(registryOf(generateImage));
    const older = z
      .array(z.looseObject({ source: z.string() }).transform(({ source: _, ...rest }) => rest))
      .parse(JSON.parse(table));
    const bind = (live: ToolSpec) =>
      expectDefined(
        bindFrozenTools(JSON.stringify(older), registryOf(live)).get("generate_image"),
        "generate_image",
      ).handler({ prompt: "a cat" }, service);
    expect((await bind({ ...generateImage, source: "skill" })).isErr()).toBe(true);
    expect((await bind(generateImage)).isOk()).toBe(true);
  });

  it("keeps a frozen tool's source", () => {
    const skill: ToolSpec = { ...echo, source: "skill" };
    const bound = bindFrozenTools(freezeToolTable(registryOf(skill)), registryOf(skill));
    expect(bound.get("echo")?.source).toBe("skill");
  });

  it("rejects a table that isn't a list of frozen specs", () => {
    const live = registryOf(echo);

    expect(() => bindFrozenTools(JSON.stringify([{ name: "echo" }]), live)).toThrow();
    expect(() => bindFrozenTools(JSON.stringify({ tools: [] }), live)).toThrow();
  });

  it("offers exactly the frozen definitions, in frozen order", () => {
    const frozen = freezeToolTable(registryOf(generateImage, echo));
    // A later invocation's live build: reordered, one description edited,
    // and a tool the turn never offered.
    const extra = { ...echo, name: "extra" };
    const live = registryOf({ ...echo, description: "echo, reworded" }, generateImage, extra);

    const bound = bindFrozenTools(frozen, live);

    expect(bound.definitions()).toEqual(registryOf(generateImage, echo).definitions());
    expect(bound.get("extra")).toBeUndefined();
  });

  it("binds a table that carries a key this build has none for", () => {
    const rows = z.array(z.looseObject({})).parse(JSON.parse(freezeToolTable(registryOf(echo))));
    const frozen = JSON.stringify(rows.map((row) => ({ ...row, durable: true })));

    const bound = expectDefined(
      bindFrozenTools(frozen, registryOf(echo)).get("echo"),
      "bound echo",
    );

    expect(bound.retry).toBe("once");
    expect(bound).not.toHaveProperty("durable");
  });

  it("dispatches to the live handler and its input normalizer", async () => {
    const frozen = freezeToolTable(registryOf(generateImage));

    const bound = expectDefined(
      bindFrozenTools(frozen, registryOf(generateImage)).get("generate_image"),
      "bound generate_image",
    );

    expect((await bound.handler({ prompt: "a cat" }, service))._unsafeUnwrap()).toBe(
      "image of a cat",
    );
    expect(bound.normalizeInput).toBe(generateImage.normalizeInput);
  });

  it("keeps a tool that didn't load this invocation, with a handler that reports it", async () => {
    const frozen = freezeToolTable(registryOf(generateImage, echo));
    const liveHandler = vi.fn();

    const bound = bindFrozenTools(frozen, registryOf({ ...generateImage, handler: liveHandler }));

    const missing = expectDefined(bound.get("echo"), "bound echo");
    // Still offered, so the request's tool list stays the frozen one.
    expect(bound.definitions().map((d) => d.name)).toEqual(["generate_image", "echo"]);
    expect((await missing.handler({ n: 1 }, service))._unsafeUnwrapErr().message).toBe(
      "the echo tool could not be loaded, so it did not run",
    );
    expect(liveHandler).not.toHaveBeenCalled();
  });

  it("takes the dispatch policy from the frozen table", () => {
    const frozen = freezeToolTable(registryOf(generateImage));
    const drifted = { ...generateImage, invocationBudget: 9, parallelSafe: false };

    const bound = expectDefined(
      bindFrozenTools(frozen, registryOf(drifted)).get("generate_image"),
      "bound generate_image",
    );

    expect(bound.invocationBudget).toBe(2);
    expect(bound.parallelSafe).toBe(true);
    expect(bound.handler).toBe(drifted.handler);
  });
});
