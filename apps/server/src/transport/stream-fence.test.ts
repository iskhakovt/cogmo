import { describe, expect, it } from "vitest";
import type { StreamEvent } from "../llm/types.js";
import { createLeaseFence, EMPTY_LEDGER, joined, retractionOf, shown } from "./stream-fence.js";

describe("createLeaseFence", () => {
  it("names an iteration's first lease, its current lease, a larger one and a smaller one", () => {
    const fence = createLeaseFence();

    expect(fence.consider(1, 12)).toEqual({ kind: "first" });
    fence.take(1, 12);
    expect(fence.consider(1, 12)).toEqual({ kind: "current" });
    expect(fence.consider(1, 11)).toEqual({ kind: "superseded" });
    expect(fence.consider(1, 13)).toEqual({ kind: "took_over" });
    fence.take(1, 13);
    expect(fence.consider(1, 12)).toEqual({ kind: "superseded" });
  });

  it("changes nothing on a consider, or on a take by a superseded lease", () => {
    const fence = createLeaseFence();
    fence.take(1, 12);
    fence.consider(1, 13);
    fence.take(1, 11);

    expect(fence.isCurrent(1, 12)).toBe(true);
    expect(fence.consider(2, 21)).toEqual({ kind: "first" });
    expect(fence.seal(2, 21)).toEqual({ kind: "not_opened" });
  });

  it("lets only the iteration's largest lease push, and none once it is sealed", () => {
    const fence = createLeaseFence();
    fence.take(1, 11);
    fence.take(1, 12);

    expect(fence.isCurrent(1, 11)).toBe(false);
    expect(fence.isCurrent(1, 12)).toBe(true);
    expect(fence.isCurrent(2, 12)).toBe(false);
    fence.seal(1, 12);
    expect(fence.isCurrent(1, 12)).toBe(false);
  });

  it("refuses a larger lease on a sealed iteration", () => {
    const fence = createLeaseFence();
    fence.take(1, 11);
    fence.seal(1, 11);

    fence.take(1, 12);
    expect(fence.consider(1, 12)).toEqual({ kind: "superseded" });
    expect(fence.seal(1, 12)).toEqual({ kind: "stale", lease: 11 });
    expect(fence.seal(1, 11)).toEqual({ kind: "sealed" });
    expect(fence.sealed()).toEqual([{ iteration: 1, lease: 11 }]);
  });

  it("refuses a seal by a lease the fence moved past, naming the held lease", () => {
    const fence = createLeaseFence();
    fence.take(1, 11);
    fence.take(1, 12);

    expect(fence.seal(1, 11)).toEqual({ kind: "stale", lease: 12 });
    expect(fence.sealed()).toEqual([]);
  });

  it("refuses a seal for an iteration no lease opened with its own outcome", () => {
    expect(createLeaseFence().seal(1, 11)).toEqual({ kind: "not_opened" });
  });

  it("reports sealed iterations in iteration order with their sealing lease", () => {
    const fence = createLeaseFence();
    fence.take(2, 21);
    fence.take(1, 11);
    fence.take(3, 31);
    fence.seal(2, 21);
    fence.seal(1, 11);

    expect(fence.sealed()).toEqual([
      { iteration: 1, lease: 11 },
      { iteration: 2, lease: 21 },
    ]);
  });
});

describe("ledgers", () => {
  const events: ReadonlyArray<StreamEvent> = [
    { type: "text_delta", text: "Hel" },
    { type: "thinking_delta", thinking: "t", signature: "s" },
    { type: "tool_start", id: "toolu_1", name: "web_search", input: {} },
    { type: "status", message: "searching" },
    { type: "tool_result", name: "web_search", output: "{}" },
    { type: "text_delta", text: "lo" },
  ];

  it("records the text and tool starts a handle was shown", () => {
    const ledger = events.reduce(shown, EMPTY_LEDGER);

    expect(ledger).toEqual({ text: "Hello", toolUseIds: ["toolu_1"] });
    expect(EMPTY_LEDGER).toEqual({ text: "", toolUseIds: [] });
  });

  it("takes back a joined ledger, and nothing for an empty one", () => {
    const earlier = shown(EMPTY_LEDGER, { type: "text_delta", text: "a" });
    const later = shown(EMPTY_LEDGER, { type: "tool_start", id: "toolu_2", name: "x", input: {} });

    expect(retractionOf(joined(earlier, later))).toEqual({
      type: "retract",
      text: "a",
      toolUseIds: ["toolu_2"],
    });
    expect(retractionOf(EMPTY_LEDGER)).toBeNull();
  });
});
