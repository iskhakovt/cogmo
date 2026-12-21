import { describe, expect, it } from "vitest";
import { DirectAppendQueue } from "./append-queue.js";

/** A promise and the function that settles it. */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe("DirectAppendQueue", () => {
  it("starts a client's append only once the one queued before it has ended", async () => {
    const queue = new DirectAppendQueue();
    const first = gate();
    const started: string[] = [];

    const a = queue.run("c-1", async () => {
      started.push("a");
      await first.opened;
      return "a";
    });
    const b = queue.run("c-1", async () => {
      started.push("b");
      return "b";
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(started).toEqual(["a"]);
    first.open();
    expect(await Promise.all([a, b])).toEqual(["a", "b"]);
    expect(started).toEqual(["a", "b"]);
  });

  it("runs the next append after one that failed, and hands the failure to its caller only", async () => {
    const queue = new DirectAppendQueue();

    const failed = queue.run("c-1", () => Promise.reject(new Error("serialization failure")));
    const next = queue.run("c-1", async () => "next");

    await expect(failed).rejects.toThrow("serialization failure");
    expect(await next).toBe("next");
  });

  it("does not hold one client's append behind another's", async () => {
    const queue = new DirectAppendQueue();
    const held = gate();

    const blocked = queue.run("c-1", () => held.opened.then(() => "c-1"));
    expect(await queue.run("c-2", async () => "c-2")).toBe("c-2");

    held.open();
    expect(await blocked).toBe("c-1");
  });
});
