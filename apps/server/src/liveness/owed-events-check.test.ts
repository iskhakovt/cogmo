import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { fakeRunInTx } from "../test/factories.js";
import {
  type OwedEventsCheck,
  type OwedEventsCheckBounds,
  owedEventsCheck,
} from "./owed-events-check.js";

const NOW = new Date("2026-11-19T09:10:00.000Z");
const BOUNDS: OwedEventsCheckBounds = { staleAfterMs: 5 * 60_000, readDeadlineMs: 10_000 };

const secondsAgo = (s: number) => new Date(NOW.getTime() - s * 1000);

describe("owedEventsCheck", () => {
  let meterProvider: MeterProvider;
  let reader: PeriodicExportingMetricReader;
  const checks: OwedEventsCheck[] = [];

  beforeEach(() => {
    reader = new PeriodicExportingMetricReader({
      exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
      exportIntervalMillis: 60_000,
    });
    meterProvider = new MeterProvider({ readers: [reader] });
  });

  afterEach(async () => {
    for (const check of checks.splice(0)) check.stop();
    clock.now = NOW;
    vi.useRealTimers();
    vi.restoreAllMocks();
    await meterProvider.shutdown();
  });

  /** The wall clock the checks read; a test moves it. */
  const clock = { now: NOW };

  function start(backlog: () => Promise<{ oldestPendingAt: Date | null; refused: number }>) {
    const read = vi.fn(backlog);
    const check = owedEventsCheck({
      runInTx: fakeRunInTx,
      store: { backlog: read },
      meter: meterProvider.getMeter("test"),
      wall: () => clock.now,
      bounds: BOUNDS,
    });
    checks.push(check);
    return { check, read };
  }

  async function gauge(): Promise<number[]> {
    const { resourceMetrics } = await reader.collect();
    return resourceMetrics.scopeMetrics
      .flatMap(({ metrics }) => metrics)
      .filter(({ descriptor }) => descriptor.name === "cogmo.owed_events.oldest_pending_age")
      .flatMap(({ dataPoints }) => dataPoints.map(({ value }) => Number(value)));
  }

  /** The verdict over one backlog read. */
  async function readingOver(backlog: { oldestPendingAt: Date | null; refused: number }) {
    const { check } = start(async () => backlog);
    check.evaluate(0);
    await new Promise((resolve) => setImmediate(resolve));
    return check.evaluate(0);
  }

  it("passes before the first read, and with nothing owed", async () => {
    const { check } = start(() => new Promise(() => {}));
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: null });
    check.stop();

    expect(await readingOver({ oldestPendingAt: null, refused: 0 })).toEqual({
      status: "pass",
      observedValue: 0,
    });
  });

  it("passes with the oldest row's age up to the threshold, and warns stale past it", async () => {
    expect(await readingOver({ oldestPendingAt: secondsAgo(300), refused: 0 })).toEqual({
      status: "pass",
      observedValue: 300,
    });
    expect(await readingOver({ oldestPendingAt: secondsAgo(301), refused: 1 })).toEqual({
      status: "warn",
      reason: "stale",
      output: "stale: the oldest owed event has waited too long",
      observedValue: 301,
      detail: null,
    });
  });

  it("warns failed while a row is refused, naming the count only", async () => {
    expect(await readingOver({ oldestPendingAt: secondsAgo(5), refused: 2 })).toEqual({
      status: "warn",
      reason: "failed",
      output: "failed: 2 owed events refused",
      observedValue: 5,
      detail: null,
    });
  });

  it("evaluates the last read and starts the next without awaiting it", async () => {
    const backlogs = [
      { oldestPendingAt: secondsAgo(400), refused: 0 },
      { oldestPendingAt: null, refused: 0 },
    ];
    const { check, read } = start(
      async () => backlogs.shift() ?? { oldestPendingAt: null, refused: 0 },
    );

    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: null });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));

    expect(check.evaluate(0)).toMatchObject({ status: "warn", reason: "stale" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: 0 });
  });

  it("keeps one read in flight", () => {
    const { check, read } = start(() => new Promise(() => {}));

    check.evaluate(0);
    check.evaluate(0);

    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps the cache on a failed read, logging the first of a streak and the recovery", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    const outcomes: Array<() => Promise<{ oldestPendingAt: Date | null; refused: number }>> = [
      async () => ({ oldestPendingAt: null, refused: 1 }),
      () => Promise.reject(new Error("database down")),
      () => Promise.reject(new Error("database down")),
      async () => ({ oldestPendingAt: null, refused: 0 }),
    ];
    const { check } = start(() => {
      const next = outcomes.shift();
      if (next === undefined) throw new Error("no more reads");
      return next();
    });
    const tick = async () => {
      const reading = check.evaluate(0);
      await new Promise((resolve) => setImmediate(resolve));
      return reading;
    };

    await tick();
    expect(await tick()).toMatchObject({ status: "warn", reason: "failed" });
    expect(await tick()).toMatchObject({ status: "warn", reason: "failed" });
    await tick();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.anything(), "liveness: reading owed events failed");
    expect(info).toHaveBeenCalledWith("liveness: reading owed events recovered");
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: 0 });
  });

  it("starts no read while one past its deadline is still running, and keeps its late result", async () => {
    vi.useFakeTimers();
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const hung = Promise.withResolvers<{ oldestPendingAt: Date | null; refused: number }>();
    const { check, read } = start(() => hung.promise);

    check.evaluate(0);
    await vi.advanceTimersByTimeAsync(BOUNDS.readDeadlineMs * 3);
    check.evaluate(0);
    expect(read).toHaveBeenCalledTimes(1);

    hung.resolve({ oldestPendingAt: null, refused: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(check.evaluate(0)).toMatchObject({ status: "warn", reason: "failed" });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("warns stale when no read has succeeded for longer than the threshold, whatever the last snapshot said", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const reads = [async () => ({ oldestPendingAt: null, refused: 0 })];
    const { check } = start(() => {
      const next = reads.shift();
      return next === undefined ? Promise.reject(new Error("database down")) : next();
    });
    check.evaluate(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: 0 });
    await new Promise((resolve) => setImmediate(resolve));

    clock.now = new Date(NOW.getTime() + BOUNDS.staleAfterMs);
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    clock.now = new Date(NOW.getTime() + BOUNDS.staleAfterMs + 1_000);

    expect(check.evaluate(0)).toEqual({
      status: "warn",
      reason: "stale",
      output: "stale: owed events could not be read for too long",
      observedValue: 301,
      detail: null,
    });
  });

  it("observes the oldest row's age on the gauge, 0 when none, nothing before a read", async () => {
    const backlogs = [
      { oldestPendingAt: secondsAgo(42), refused: 0 },
      { oldestPendingAt: null, refused: 0 },
    ];
    const { check } = start(async () => backlogs.shift() ?? { oldestPendingAt: null, refused: 0 });
    expect(await gauge()).toEqual([]);

    check.evaluate(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await gauge()).toEqual([42]);
    check.evaluate(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await gauge()).toEqual([0]);
  });

  it("stops observing the gauge on stop()", async () => {
    const { check } = start(async () => ({ oldestPendingAt: secondsAgo(42), refused: 0 }));
    check.evaluate(0);
    await new Promise((resolve) => setImmediate(resolve));

    check.stop();
    check.stop();

    expect(await gauge()).toEqual([]);
  });
});
