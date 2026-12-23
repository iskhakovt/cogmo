import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { CachedRead } from "./cached-read.js";

const START = new Date("2026-11-19T09:00:00.000Z");
const DEADLINE_MS = 10_000;

/** The wall clock the read stamps; a test moves it. */
const clock = { now: START };

function cached(read: () => Promise<number>) {
  const spy = vi.fn(read);
  return {
    read: spy,
    cache: new CachedRead({
      read: spy,
      deadlineMs: DEADLINE_MS,
      wall: () => clock.now,
      subject: "test rows",
    }),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  clock.now = START;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("CachedRead", () => {
  it("holds no value and dates itself from construction before the first read", () => {
    const { cache } = cached(() => new Promise(() => {}));

    expect(cache.value).toBeNull();
    expect(cache.readAt).toEqual(START);
  });

  it("keeps one read in flight, however many refreshes ask", () => {
    const { cache, read } = cached(() => new Promise(() => {}));

    cache.refresh();
    cache.refresh();
    cache.refresh();

    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stamps a successful read with the wall clock when it completes", async () => {
    const { cache } = cached(async () => 7);
    clock.now = new Date(START.getTime() + 60_000);

    cache.refresh();
    await settle();

    expect(cache.value).toBe(7);
    expect(cache.readAt).toEqual(clock.now);
  });

  it("keeps the last value and its age on a failed read, logging the first of a streak and the recovery", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    const outcomes: Array<() => Promise<number>> = [
      async () => 1,
      () => Promise.reject(new Error("database down")),
      () => Promise.reject(new Error("database down")),
      async () => 2,
    ];
    const { cache } = cached(() => {
      const next = outcomes.shift();
      if (next === undefined) throw new Error("no more reads");
      return next();
    });

    cache.refresh();
    await settle();
    const firstReadAt = cache.readAt;
    clock.now = new Date(START.getTime() + 120_000);
    cache.refresh();
    await settle();
    cache.refresh();
    await settle();

    expect(cache.value).toBe(1);
    expect(cache.readAt).toEqual(firstReadAt);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.anything(), "liveness: reading test rows failed");

    cache.refresh();
    await settle();
    expect(cache.value).toBe(2);
    expect(cache.readAt).toEqual(clock.now);
    expect(info).toHaveBeenCalledWith("liveness: reading test rows recovered");
  });

  it("logs a read past its deadline once, starts no other, and keeps its late result", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const hung = Promise.withResolvers<number>();
    const { cache, read } = cached(() => hung.promise);

    cache.refresh();
    await vi.advanceTimersByTimeAsync(DEADLINE_MS * 3);
    cache.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);

    hung.resolve(5);
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.value).toBe(5);
  });
});
