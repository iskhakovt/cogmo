import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { expectDefined } from "../test/assertions.js";
import {
  type CronCheckBounds,
  type CronObservation,
  type CronObservations,
  cronChecks,
  overdueAt,
} from "./cron-check.js";

const NOW = new Date("2026-12-22T09:00:30.000Z");
const BOUNDS: CronCheckBounds = {
  readEveryMs: 60_000,
  unreadAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
  reconcileGraceMs: 5 * 60_000,
};
const MINUTE = 60_000;
const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");

const settle = () => new Promise((resolve) => setImmediate(resolve));
const later = (ms: number) => new Date(NOW.getTime() + ms);

function observed(
  kind: CronObservation["schedule"]["kind"],
  lastCompletedAt: Date | null,
  createdAt = LONG_AGO,
): CronObservation {
  return { schedule: kind === "missing" ? { kind } : { kind, createdAt }, lastCompletedAt };
}

describe("overdueAt", () => {
  it.each([
    ["per-minute", "* * * * *", "2026-12-22T09:00:01.000Z", "2026-12-22T09:07:00.000Z"],
    ["six-hourly", "17 */6 * * *", "2026-12-22T06:17:01.000Z", "2026-12-22T18:22:00.000Z"],
    ["daily", "41 4 * * *", "2026-12-22T04:41:01.000Z", "2026-12-23T05:11:00.000Z"],
    ["weekly", "0 3 * * 0", "2026-12-20T03:00:01.000Z", "2026-12-27T03:30:00.000Z"],
  ])("counts a %s cron from its last run", (_period, schedule, reference, expected) => {
    expect(overdueAt(schedule, new Date(reference)).toISOString()).toBe(expected);
  });
});

describe("cronChecks", () => {
  const clock = { now: NOW };

  afterEach(() => {
    clock.now = NOW;
    vi.restoreAllMocks();
  });

  function start(result: () => Promise<CronObservations>, ids = ["ticker"]) {
    const read = vi.fn(result);
    const checks = cronChecks({
      crons: ids.map((functionId) => ({ functionId, schedule: "* * * * *" })),
      read,
      wall: () => clock.now,
      bounds: BOUNDS,
    });
    const check = expectDefined(checks[0], "the first entry");
    return { check, checks, read };
  }

  /** The verdict `elapsedMs` after the check started, over a read made then. */
  async function readingAt(elapsedMs: number, observation: CronObservation) {
    clock.now = NOW;
    const { check } = start(async () => new Map([["ticker", observation]]));
    clock.now = later(elapsedMs);
    check.evaluate(0);
    await settle();
    return check.evaluate(0);
  }

  it("is one entry per cron, passing before the first read, over one shared read", () => {
    const { checks, read } = start(async () => new Map(), ["ticker", "sweeper"]);
    expect(checks.map((c) => [c.check, c.componentId])).toEqual([
      ["crons:heartbeat", "ticker"],
      ["crons:heartbeat", "sweeper"],
    ]);
    for (const check of checks) {
      expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: null });
    }
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("passes with the last run's age while the cron keeps completing", async () => {
    expect(await readingAt(0, observed("active", later(-20_000)))).toEqual({
      status: "pass",
      observedValue: 20,
    });
  });

  it("warns overdue past the cutoff, and not at it", async () => {
    const last = new Date("2026-12-22T09:00:01.000Z");
    const cutoff = new Date("2026-12-22T09:07:00.000Z").getTime() - NOW.getTime();
    expect(await readingAt(cutoff, observed("active", last))).toMatchObject({ status: "pass" });
    expect(await readingAt(cutoff + 1_000, observed("active", last))).toEqual({
      status: "warn",
      reason: "overdue",
      output: "overdue: the cron has not completed a run on schedule",
      observedValue: 420,
      detail: 'schedule="* * * * *" last=2026-12-22T09:00:01.000Z',
    });
  });

  it("turns overdue with no new read, as the last one ages", async () => {
    const last = new Date("2026-12-22T08:53:01.000Z");
    const { check, read } = start(async () => new Map([["ticker", observed("active", last)]]));
    clock.now = later(-45_000);
    check.evaluate(0);
    await settle();
    expect(check.evaluate(0)).toMatchObject({ status: "pass" });
    clock.now = later(-29_000);
    expect(check.evaluate(0)).toMatchObject({ status: "warn", reason: "overdue" });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("counts a recreated Schedule from its creation, not a run from before it", async () => {
    const old = later(-60 * MINUTE);
    expect(await readingAt(0, observed("active", old, later(-MINUTE)))).toMatchObject({
      status: "pass",
    });
  });

  it("counts a cron that never completed a run from its Schedule's creation", async () => {
    expect(await readingAt(0, observed("active", null, later(-MINUTE)))).toEqual({
      status: "pass",
      observedValue: null,
    });
    expect(await readingAt(0, observed("active", null, later(-10 * MINUTE)))).toMatchObject({
      reason: "overdue",
      observedValue: null,
      detail: 'schedule="* * * * *" last=none',
    });
  });

  it.each([
    ["paused", "paused: the cron's Temporal Schedule is paused"],
    ["missing", "missing: the cron has no Temporal Schedule"],
  ] as const)("warns %s once boot has had time to reconcile", async (kind, output) => {
    const grace = BOUNDS.reconcileGraceMs;
    expect(await readingAt(grace, observed(kind, later(grace)))).toMatchObject({ status: "pass" });
    expect(await readingAt(grace + 1_000, observed(kind, later(grace)))).toMatchObject({
      status: "warn",
      reason: kind,
      output,
    });
  });

  it("warns overdue inside the reconcile grace, whatever the Schedule's state", async () => {
    for (const kind of ["paused", "missing"] as const) {
      expect(await readingAt(0, observed(kind, later(-60 * MINUTE)))).toMatchObject({
        reason: "overdue",
      });
    }
    expect(await readingAt(0, observed("missing", null))).toMatchObject({ status: "pass" });
  });

  it("reads at most once a minute", async () => {
    const { check, read } = start(async () => new Map([["ticker", observed("active", NOW)]]));
    for (const elapsed of [0, 15_000, 59_000]) {
      clock.now = later(elapsed);
      check.evaluate(0);
      await settle();
    }
    expect(read).toHaveBeenCalledTimes(1);
    clock.now = later(MINUTE);
    check.evaluate(0);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("warns stale once no read has succeeded for 5 minutes, and logs the failure once", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { check } = start(() => Promise.reject(new Error("unavailable")));
    for (const elapsed of [0, MINUTE, BOUNDS.unreadAfterMs]) {
      clock.now = later(elapsed);
      expect(check.evaluate(0)).toMatchObject({ status: "pass" });
      await settle();
    }
    clock.now = later(BOUNDS.unreadAfterMs + 1_000);
    expect(check.evaluate(0)).toEqual({
      status: "warn",
      reason: "stale",
      output: "stale: cron runs could not be read for too long",
      observedValue: 301,
      detail: null,
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "liveness: reading cron runs failed",
    );
  });
});
