import { describe, expect, it } from "vitest";
import { turnInterruptSignal } from "./turn-interrupt.js";

describe("turnInterruptSignal", () => {
  it("is named turnInterrupt, the name a run in flight and its sender share", () => {
    expect(turnInterruptSignal.name).toBe("turnInterrupt");
  });
});
