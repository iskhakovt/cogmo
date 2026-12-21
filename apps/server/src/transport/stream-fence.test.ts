import { describe, expect, it } from "vitest";
import type { StreamEvent } from "../llm/types.js";
import { type StreamFence, StreamKeyFence } from "./stream-fence.js";

function at(iteration: number, lease: number): Extract<StreamFence, { kind: "iteration" }> {
  return { kind: "iteration", iteration, lease };
}

const APPEND: StreamFence = { kind: "append" };

function text(value: string): StreamEvent {
  return { type: "text_delta", text: value };
}

function toolStart(id: string): StreamEvent {
  return { type: "tool_start", id, name: "web_search", input: {} };
}

const FORWARD = { kind: "forward", retract: null } as const;
const DROP = { kind: "drop" } as const;

describe("StreamKeyFence", () => {
  it("forwards an iteration's pushes under the lease that opened it", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));

    expect(fence.push(at(1, 11), text("a"))).toEqual(FORWARD);
    expect(fence.push(at(1, 11), text("b"))).toEqual(FORWARD);
  });

  it("drops a push for an iteration no attempt opened", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));

    expect(fence.push(at(2, 11), text("a"))).toEqual(DROP);
  });

  it("drops a smaller lease's pushes once a larger one opened the iteration", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 12));
    fence.open(at(1, 11));

    expect(fence.push(at(1, 11), text("late"))).toEqual(DROP);
    expect(fence.push(at(1, 12), text("live"))).toEqual(FORWARD);
  });

  it("takes back what a smaller lease pushed at the larger lease's first push, once", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));
    fence.push(at(1, 11), text("Hel"));
    fence.push(at(1, 11), text("lo"));
    fence.push(at(1, 11), toolStart("toolu_1"));
    fence.push(at(1, 11), { type: "thinking_delta", thinking: "t", signature: "s" });
    fence.open(at(1, 12));

    expect(fence.push(at(1, 11), text("late"))).toEqual(DROP);
    expect(fence.push(at(1, 12), text("Hi"))).toEqual({
      kind: "forward",
      retract: { type: "retract", text: "Hello", toolUseIds: ["toolu_1"] },
    });
    expect(fence.push(at(1, 12), text(" there"))).toEqual(FORWARD);
  });

  it("takes back every superseded lease's pushes when two larger leases open before either pushes", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));
    fence.push(at(1, 11), text("one"));
    fence.open(at(1, 12));
    fence.open(at(1, 13));

    expect(fence.push(at(1, 12), text("two"))).toEqual(DROP);
    expect(fence.push(at(1, 13), text("three"))).toEqual({
      kind: "forward",
      retract: { type: "retract", text: "one", toolUseIds: [] },
    });
  });

  it("owes only its own pushes once a lease that took back the one before it is superseded", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));
    fence.push(at(1, 11), text("one"));
    fence.open(at(1, 12));
    fence.push(at(1, 12), text("two"));
    fence.open(at(1, 13));

    expect(fence.push(at(1, 13), text("three"))).toEqual({
      kind: "forward",
      retract: { type: "retract", text: "two", toolUseIds: [] },
    });
  });

  it("owes nothing when the superseded lease pushed nothing", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));
    fence.open(at(1, 12));

    expect(fence.push(at(1, 12), text("a"))).toEqual(FORWARD);
  });

  it("reopening under the same lease keeps what it pushed and owes nothing", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));
    fence.push(at(1, 11), text("a"));
    fence.open(at(1, 11));

    expect(fence.push(at(1, 11), text("b"))).toEqual(FORWARD);
  });

  it("seals by the iteration's largest lease and drops every later push for it", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));
    fence.push(at(1, 11), text("a"));

    expect(fence.seal(at(1, 11))).toEqual({ kind: "sealed" });
    expect(fence.push(at(1, 11), text("b"))).toEqual(DROP);
    fence.open(at(1, 12));
    expect(fence.push(at(1, 12), text("c"))).toEqual(DROP);
    expect(fence.sealed()).toEqual([{ iteration: 1, lease: 11 }]);
  });

  it("refuses a seal by a lease the fence moved past, naming the held lease", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));
    fence.open(at(1, 12));

    expect(fence.seal(at(1, 11))).toEqual({ kind: "stale", lease: 12 });
    expect(fence.sealed()).toEqual([]);
  });

  it("keeps the first sealing lease when a larger one seals after it", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));
    fence.seal(at(1, 11));
    fence.open(at(1, 12));

    expect(fence.seal(at(1, 12))).toEqual({ kind: "stale", lease: 11 });
    expect(fence.seal(at(1, 11))).toEqual({ kind: "sealed" });
    expect(fence.sealed()).toEqual([{ iteration: 1, lease: 11 }]);
  });

  it("refuses a seal for an iteration no attempt opened", () => {
    const fence = new StreamKeyFence();

    expect(fence.seal(at(1, 11))).toEqual({ kind: "stale", lease: 11 });
  });

  it("reports sealed iterations in iteration order with their sealing lease", () => {
    const fence = new StreamKeyFence();
    fence.open(at(2, 21));
    fence.open(at(1, 11));
    fence.open(at(3, 31));
    fence.seal(at(2, 21));
    fence.seal(at(1, 11));

    expect(fence.sealed()).toEqual([
      { iteration: 1, lease: 11 },
      { iteration: 2, lease: 21 },
    ]);
  });

  it("forwards appends until the key closes, and drops everything after", () => {
    const fence = new StreamKeyFence();
    fence.open(at(1, 11));
    fence.seal(at(1, 11));
    fence.open(APPEND);
    fence.open(at(2, 21));

    expect(fence.push(APPEND, toolStart("toolu_1"))).toEqual(FORWARD);
    fence.close();
    expect(fence.closed).toBe(true);
    expect(fence.push(APPEND, text("sorry"))).toEqual(DROP);
    expect(fence.push(at(2, 21), text("a"))).toEqual(DROP);
  });
});
