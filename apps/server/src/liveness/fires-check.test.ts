import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { type FiresCheckBounds, firesCheck } from "./fires-check.js";

const NOW = new Date("2026-11-19T09:10:00.000Z");
const BOUNDS: FiresCheckBounds = {
  unresolvedAfterMs: 15 * 60_000,
  unreadAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
};

const secondsAgo = (s: number) => new Date(NOW.getTime() - s * 1000);
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("firesCheck", () => {
  const clock = { now: NOW };

  afterEach(() => {
    clock.now = NOW;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function start(oldest: () => Promise<Date | null>) {
    const read = vi.fn(oldest);
    const check = firesCheck({ oldestOwedFireAt: read, wall: () => clock.now, bounds: BOUNDS });
    return { check, read };
  }

  async function readingOver(oldest: Date | null) {
    const { check } = start(async () => oldest);
    check.evaluate(0);
    await settle();
    return check.evaluate(0);
  }

  it("is the scheduled-task fires entry", () => {
    const { check } = start(async () => null);
    expect([check.check, check.componentId]).toEqual(["fires:unresolved", "scheduled-task-fires"]);
  });

  it("passes before the first read, and with no fire owed", async () => {
    const { check } = start(() => new Promise(() => {}));
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: null });
    expect(await readingOver(null)).toEqual({ status: "pass", observedValue: 0 });
  });

  it("passes with the oldest owed fire up to 15 minutes old, and warns stale past it", async () => {
    expect(await readingOver(secondsAgo(900))).toEqual({ status: "pass", observedValue: 900 });
    expect(await readingOver(secondsAgo(901))).toEqual({
      status: "warn",
      reason: "stale",
      output: "stale: a scheduled-task fire has waited too long for its admission",
      observedValue: 901,
      detail: null,
    });
  });

  it("keeps one read in flight", () => {
    const { check, read } = start(() => new Promise(() => {}));
    check.evaluate(0);
    check.evaluate(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps the last result on a failed read, and warns stale once no read has succeeded for 5 minutes", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const results: Array<() => Promise<Date | null>> = [
      async () => secondsAgo(10),
      async () => Promise.reject(new Error("db down")),
    ];
    const { check } = start(() =>
      (results.shift() ?? (async () => Promise.reject(new Error("db down"))))(),
    );

    check.evaluate(0);
    await settle();
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: 10 });
    await settle();

    clock.now = new Date(NOW.getTime() + 5 * 60_000 + 1_000);
    expect(check.evaluate(0)).toEqual({
      status: "warn",
      reason: "stale",
      output: "stale: scheduled-task fires could not be read for too long",
      observedValue: 301,
      detail: null,
    });
  });

  it("logs a read past its deadline once, and starts no second read while it runs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { check, read } = start(() => new Promise(() => {}));

    check.evaluate(0);
    await vi.advanceTimersByTimeAsync(BOUNDS.readDeadlineMs + 1);
    check.evaluate(0);

    expect(read).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      "liveness: reading scheduled-task fires failed",
    );
  });
});
