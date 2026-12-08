import { describe, expect, it } from "vitest";
import { observerFunction } from "./observer-function.js";

describe("observerFunction", () => {
  it("runs one fire at a time per conversation, on a lane of its own", () => {
    const fn = observerFunction();

    expect(fn).toMatchObject({
      id: "observer",
      trigger: "conversation/idle",
      workflowType: "observerWorkflow",
      lane: { scope: "observer", limit: 1 },
      debounce: null,
      cancelOn: null,
    });
    const event = {
      name: "conversation/idle",
      id: "e",
      data: { conversationId: "conv-9" },
    } as const;
    expect(fn.lane?.key?.(event)).toBe("conv-9");
  });
});
