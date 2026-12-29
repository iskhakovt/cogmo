import { ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Service } from "../agent/service.js";
import type { ToolSpec } from "../agent/tools.js";
import { expectDefined } from "./assertions.js";
import { evalTools } from "./live-eval.js";

describe("evalTools", () => {
  const call = (
    tool: string,
    input: Record<string, unknown>,
    toolResult?: (tool: string, input: unknown) => string | undefined,
  ) =>
    expectDefined(evalTools(toolResult, []).get(tool), tool).handler(
      input,
      mock<Service>(),
      undefined,
    );

  it("answers a stubbed tool with the case's result, or a canned one", async () => {
    const page = (tool: string) => (tool === "fetch_url" ? "the page" : undefined);
    const fetched = await call("fetch_url", { url: "https://example.com/post" }, page);
    expect(fetched._unsafeUnwrap()).toBe("the page");
    const retained = await call("memory_retain", { content: "Has a cat" }, page);
    expect(retained._unsafeUnwrap()).toBe("Remembered.");
  });

  it("refuses the arguments production refuses", async () => {
    const retained = await call("memory_retain", { content: "Has a cat", context: null });
    expect(retained.isErr()).toBe(true);
  });

  it("registers an eval's own tools, over the harness's tool of the same name", async () => {
    const own = (name: string): ToolSpec => ({
      name,
      description: "The eval's own.",
      inputSchema: { type: "object" },
      retry: "safe",
      requires: "any_turn",
      handler: async () => ok("own result"),
    });
    const tools = evalTools(undefined, [own("draft_skill"), own("bin_day")]);
    for (const name of ["draft_skill", "bin_day"]) {
      const tool = expectDefined(tools.get(name), name);
      expect((await tool.handler({}, mock<Service>(), undefined))._unsafeUnwrap()).toBe(
        "own result",
      );
    }
    const harness = evalTools(undefined, []).definitions();
    expect(tools.definitions()).toHaveLength(harness.length + 1);
  });
});
