import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProcessingOperation } from "../memory/hindsight.js";
import {
  type MemoryOperationsCheckBounds,
  memoryOperationsCheck,
} from "./memory-operations-check.js";

const START = new Date("2026-12-29T09:00:00.000Z");
const BOUNDS: MemoryOperationsCheckBounds = {
  stuckAfterMs: 60 * 60_000,
  unreadAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
};
const clock = { now: START };
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  clock.now = START;
  vi.restoreAllMocks();
});

function op(id: string, stillMs: number, type = "consolidation"): ProcessingOperation {
  return { id, type, movedAt: new Date(START.getTime() - stillMs) };
}

function start(read: () => Promise<ReadonlyArray<ProcessingOperation>>) {
  return memoryOperationsCheck({ read, wall: () => clock.now, bounds: BOUNDS });
}

async function readingOf(operations: ReadonlyArray<ProcessingOperation>) {
  const check = start(async () => operations);
  check.evaluate(0);
  await settle();
  return check.evaluate(0);
}

describe("memoryOperationsCheck", () => {
  it("passes before the first read, with no operation, and with one that moved within the hour", async () => {
    const pass = { status: "pass", observedValue: null };
    expect(start(() => new Promise(() => {})).evaluate(0)).toEqual(pass);
    expect(await readingOf([])).toEqual(pass);
    expect(await readingOf([op("a", BOUNDS.stuckAfterMs - 1)])).toEqual(pass);
  });

  it("warns wedged at an hour without a move, naming the command and the stillest operations", async () => {
    const hour = BOUNDS.stuckAfterMs;
    const reading = await readingOf([
      op("fresh", 1_000),
      op("a", hour),
      op("b", hour + 1_000, "retain"),
      op("c", hour + 2_000),
      op("d", hour + 3_000),
    ]);
    expect(reading).toEqual({
      status: "warn",
      reason: "wedged",
      output: "wedged: a Hindsight operation stopped moving; run `hindsight-admin worker-status`",
      observedValue: 3_603,
      detail: "count=4 consolidation=d consolidation=c retain=b",
    });
  });

  it("warns stale once no read has succeeded for longer than five minutes", async () => {
    const check = start(() => Promise.reject(new Error("down")));
    check.evaluate(0);
    await settle();
    clock.now = new Date(START.getTime() + BOUNDS.unreadAfterMs);
    expect(check.evaluate(0).status).toBe("pass");
    await settle();
    clock.now = new Date(START.getTime() + BOUNDS.unreadAfterMs + 1_000);
    expect(check.evaluate(0)).toEqual({
      status: "warn",
      reason: "stale",
      output: "stale: Hindsight's operations could not be read for too long",
      observedValue: 301,
      detail: null,
    });
  });

  it("gives each read its deadline", () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const read = vi.fn(async (_signal: AbortSignal) => []);
    memoryOperationsCheck({ read, wall: () => clock.now, bounds: BOUNDS }).evaluate(0);
    expect(timeout).toHaveBeenCalledWith(BOUNDS.readDeadlineMs);
    expect(read).toHaveBeenCalledWith(timeout.mock.results[0]?.value);
  });
});
