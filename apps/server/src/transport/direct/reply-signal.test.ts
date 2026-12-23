import { describe, expect, it } from "vitest";
import { DirectReplySignal } from "./reply-signal.js";

/** Whether `promise` has settled, checked after the microtasks queued so far run. */
async function settled(promise: Promise<void>): Promise<boolean> {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

describe("DirectReplySignal", () => {
  it("wakes every registration for the client, and no other client's", async () => {
    const signal = new DirectReplySignal();
    const first = signal.register("a");
    const second = signal.register("a");
    const other = signal.register("b");

    signal.notify("a");

    expect(await settled(first.woken)).toBe(true);
    expect(await settled(second.woken)).toBe(true);
    expect(await settled(other.woken)).toBe(false);
  });

  it("keeps a notify that comes before the wait: the registration stays woken", async () => {
    const signal = new DirectReplySignal();
    const waiter = signal.register("a");

    signal.notify("a");
    await new Promise((resolve) => setImmediate(resolve));

    expect(await settled(waiter.woken)).toBe(true);
  });

  it("no longer wakes a disposed registration", async () => {
    const signal = new DirectReplySignal();
    const disposed = signal.register("a");
    disposed.dispose();
    const kept = signal.register("a");

    signal.notify("a");

    expect(await settled(disposed.woken)).toBe(false);
    expect(await settled(kept.woken)).toBe(true);
  });
});
