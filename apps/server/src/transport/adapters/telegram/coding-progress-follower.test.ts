import { describe, expect, it, vi } from "vitest";
import { planQuestion } from "../../../agent/coding/plan-keyboard.js";
import type { CodingProgressSnapshot } from "../../../agent/coding/progress-snapshot.js";
import { CodingStreamingRegistry } from "../../../agent/coding/streaming-registry.js";
import { createCodingProgressFollower } from "./coding-progress-follower.js";

const SNAPSHOT: CodingProgressSnapshot = {
  goal: "do a thing",
  status: "awaiting_approval",
  plan: "## Plan",
  planApproved: false,
  failure: null,
  checked: true,
};

function harness() {
  const registry = CodingStreamingRegistry.create({
    endedTasks: async () => new Set(),
    sweepIntervalMs: 60_000,
  });
  const subscribe = vi.spyOn(registry, "subscribe");
  const snapshot = vi.fn(async () => SNAPSHOT);
  const bot = {
    sendMessage: vi.fn(async () => ({ message_id: 1 })),
    editMessageText: vi.fn(async () => ({})),
    ask: vi.fn(async () => undefined),
  };
  const follower = createCodingProgressFollower({ registry, snapshot }, bot);
  return { registry, subscribe, snapshot, bot, follower };
}

function tick(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

describe("createCodingProgressFollower", () => {
  it("starts one renderer per task and chat, which posts the row's plan", async () => {
    const h = harness();

    expect(h.follower.follow({ taskId: "t1", platformAddress: "42" })).toBe("following");
    expect(h.follower.follow({ taskId: "t1", platformAddress: "42" })).toBe("following");
    await tick();

    expect(h.subscribe).toHaveBeenCalledTimes(1);
    expect(h.snapshot).toHaveBeenCalledWith("t1");
    expect(h.bot.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.bot.ask).toHaveBeenCalledExactlyOnceWith(
      42,
      planQuestion({ taskId: "t1", goal: "do a thing" }, "## Plan"),
    );
    h.registry.close();
  });

  it("starts a renderer for each chat of the same task", () => {
    const h = harness();

    h.follower.follow({ taskId: "t1", platformAddress: "42" });
    h.follower.follow({ taskId: "t1", platformAddress: "-100" });

    expect(h.subscribe).toHaveBeenCalledTimes(2);
    h.registry.close();
  });

  it("refuses an address that is no chat id", () => {
    const h = harness();

    expect(h.follower.follow({ taskId: "t1", platformAddress: "not-a-chat" })).toBe(
      "follow_failed",
    );
    expect(h.subscribe).not.toHaveBeenCalled();
    h.registry.close();
  });
});
