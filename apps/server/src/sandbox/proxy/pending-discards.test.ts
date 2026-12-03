import { describe, expect, it } from "vitest";
import { PendingDiscards } from "./pending-discards.js";

describe("PendingDiscards", () => {
  it("hides a watched name until its watch is released", () => {
    const pending = new PendingDiscards();
    pending.watch("v");
    expect(pending.hidden("v")).toBe(true);
    pending.release("v");
    expect(pending.hidden("v")).toBe(false);
  });

  it("keeps a name watched twice hidden until both watches are released", () => {
    const pending = new PendingDiscards();
    pending.watch("v");
    pending.watch("v");
    pending.release("v");
    expect(pending.hidden("v")).toBe(true);
    pending.release("v");
    expect(pending.hidden("v")).toBe(false);
  });

  it("shows a watched name a named create returned, and forgets the mark once released", () => {
    const pending = new PendingDiscards();
    pending.watch("v");
    pending.returned("v");
    expect(pending.hidden("v")).toBe(false);
    expect(pending.wasReturned("v")).toBe(true);
    pending.release("v");
    expect(pending.wasReturned("v")).toBe(false);
  });

  it("ignores a release or a return of a name it does not watch", () => {
    const pending = new PendingDiscards();
    pending.returned("v");
    pending.release("v");
    pending.watch("v");
    expect(pending.hidden("v")).toBe(true);
  });
});
