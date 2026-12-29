import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Service } from "../agent/service.js";
import { expectDefined } from "./assertions.js";
import { evalTools } from "./live-eval.js";

describe("evalTools", () => {
  const call = (
    tool: string,
    input: Record<string, unknown>,
    toolResult?: (tool: string, input: unknown) => string | undefined,
  ) =>
    expectDefined(evalTools(toolResult).get(tool), tool).handler(input, mock<Service>(), undefined);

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
});
