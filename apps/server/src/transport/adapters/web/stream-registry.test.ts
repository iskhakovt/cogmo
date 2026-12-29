import { describe, expect, it } from "vitest";
import type { SseFrame } from "./stream-registry.js";
import { WebStreamRegistry } from "./stream-registry.js";

function recorder(): { send: (f: SseFrame) => boolean; frames: SseFrame[] } {
  const frames: SseFrame[] = [];
  return {
    send: (f) => {
      frames.push(f);
      return true;
    },
    frames,
  };
}

describe("WebStreamRegistry", () => {
  it("routes a frame to the registered connection", () => {
    const reg = new WebStreamRegistry();
    const conn = recorder();
    reg.register("tab-1", "c-1", conn);
    expect(reg.streamFor("tab-1", "c-1")?.connection.send({ data: "x" })).toBe(true);
    expect(conn.frames).toEqual([{ data: "x" }]);
  });

  it("finds no stream where none is registered for the address", () => {
    const reg = new WebStreamRegistry();
    expect(reg.streamFor("missing", "c-1")).toBeUndefined();
  });

  it("finds no stream for a conversation other than the one it was opened for", () => {
    const reg = new WebStreamRegistry();
    reg.register("tab-1", "c-1", recorder());
    expect(reg.streamFor("tab-1", "c-2")).toBeUndefined();
    expect(reg.streamAt("tab-1")?.conversationId).toBe("c-1");
  });

  it("deregister removes the connection", () => {
    const reg = new WebStreamRegistry();
    const off = reg.register("tab-1", "c-1", recorder());
    expect(reg.size).toBe(1);
    off();
    expect(reg.size).toBe(0);
    expect(reg.streamFor("tab-1", "c-1")).toBeUndefined();
  });

  it("has an address while its latest connection is registered", () => {
    const reg = new WebStreamRegistry();
    expect(reg.has("tab-1")).toBe(false);
    const offFirst = reg.register("tab-1", "c-1", recorder());
    const offSecond = reg.register("tab-1", "c-1", recorder());
    offFirst();
    expect(reg.has("tab-1")).toBe(true);
    offSecond();
    expect(reg.has("tab-1")).toBe(false);
  });

  it("a reconnect replaces the connection and the stale deregister is a no-op", () => {
    const reg = new WebStreamRegistry();
    const first = recorder();
    const second = recorder();
    const offFirst = reg.register("tab-1", "c-1", first);
    reg.register("tab-1", "c-1", second); // reconnect — same address, new connection

    // The stale connection's deregister must not evict the live one.
    offFirst();
    expect(reg.streamFor("tab-1", "c-1")?.connection.send({ data: "y" })).toBe(true);
    expect(second.frames).toEqual([{ data: "y" }]);
    expect(first.frames).toEqual([]);
  });
});
