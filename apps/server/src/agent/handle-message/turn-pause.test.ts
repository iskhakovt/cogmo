import { describe, expect, it } from "vitest";
import { decidePaused, pauseDeadline, pauseEntry, pauseResumeAt } from "./turn-pause.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TIMER = { initialMs: MINUTE, maxMs: HOUR };
const FAR = Number.MAX_SAFE_INTEGER;

describe("pauseDeadline", () => {
  it("is the admission time plus the ceiling", () => {
    expect(pauseDeadline("2026-12-21T09:00:00.000Z", 24 * HOUR)).toBe(
      Date.parse("2026-12-22T09:00:00.000Z"),
    );
  });
});

describe("pauseResumeAt", () => {
  it("waits one minute for the first pause, doubling per generation", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((g) => pauseResumeAt(0, g, TIMER, FAR))).toEqual([
      MINUTE,
      2 * MINUTE,
      4 * MINUTE,
      8 * MINUTE,
      16 * MINUTE,
      32 * MINUTE,
      HOUR,
    ]);
  });

  it("waits at most an hour, up to the fiftieth pause", () => {
    expect(pauseResumeAt(1_000, 8, TIMER, FAR)).toBe(1_000 + HOUR);
    expect(pauseResumeAt(1_000, 50, TIMER, FAR)).toBe(1_000 + HOUR);
  });

  it("wakes no later than the deadline", () => {
    expect(pauseResumeAt(1_000, 3, TIMER, 1_000 + MINUTE)).toBe(1_000 + MINUTE);
    expect(pauseResumeAt(1_000, 1, TIMER, 1_000 + MINUTE)).toBe(1_000 + MINUTE);
    expect(pauseResumeAt(1_000, 1, TIMER, 1_000 + MINUTE + 1)).toBe(1_000 + MINUTE);
  });
});

describe("pauseEntry", () => {
  const at = { now: 1_000, deadline: 2_000, generation: 0, maxPauses: 50 };

  it("pauses at the next generation before the deadline", () => {
    expect(pauseEntry(at)).toEqual({ kind: "pause", generation: 1 });
    expect(pauseEntry({ ...at, generation: 49 })).toEqual({ kind: "pause", generation: 50 });
  });

  it("fails at once at or past the deadline", () => {
    expect(pauseEntry({ ...at, now: 2_000 })).toEqual({ kind: "fail", at: "deadline" });
    expect(pauseEntry({ ...at, now: 3_000 })).toEqual({ kind: "fail", at: "deadline" });
  });

  it("fails the pausing failure after the last pause", () => {
    expect(pauseEntry({ ...at, generation: 50 })).toEqual({ kind: "fail", at: "max_pauses" });
  });

  it("reads the deadline before the pause count", () => {
    expect(pauseEntry({ ...at, now: 2_000, generation: 50 })).toEqual({
      kind: "fail",
      at: "deadline",
    });
  });
});

describe("decidePaused", () => {
  const none = { abandon: false, resumeNow: false };
  const at = {
    status: "paused" as const,
    now: 1_000,
    resumeAt: 1_500,
    deadline: 3_000,
    pending: none,
    interruptRequested: false,
  };
  const both = { abandon: true, resumeNow: true };

  it("ends a terminal turn first, the deadline, the timer, both controls and an interrupt notwithstanding", () => {
    for (const status of ["completed", "interrupted", "failed"] as const) {
      expect(
        decidePaused({ ...at, status, now: 5_000, pending: both, interruptRequested: true }),
      ).toEqual({ kind: "terminal" });
    }
  });

  it("fails at the deadline before both controls, an interrupt and a due timer", () => {
    expect(decidePaused({ ...at, now: 3_000 })).toEqual({ kind: "deadline" });
    expect(
      decidePaused({
        ...at,
        resumeAt: 3_000,
        now: 3_000,
        pending: both,
        interruptRequested: true,
      }),
    ).toEqual({ kind: "deadline" });
  });

  it("takes a pending abandon before an interrupt, a pending resume and a due timer", () => {
    expect(decidePaused({ ...at, pending: { abandon: true, resumeNow: false } })).toEqual({
      kind: "abandon",
    });
    expect(decidePaused({ ...at, now: 2_000, pending: both, interruptRequested: true })).toEqual({
      kind: "abandon",
    });
  });

  it("takes a recorded interrupt before a pending resume and a due timer", () => {
    expect(decidePaused({ ...at, interruptRequested: true })).toEqual({ kind: "interrupt" });
    expect(
      decidePaused({
        ...at,
        now: 2_000,
        pending: { abandon: false, resumeNow: true },
        interruptRequested: true,
      }),
    ).toEqual({ kind: "interrupt" });
  });

  it("resumes on a pending resume_now before the timer is due", () => {
    expect(decidePaused({ ...at, pending: { abandon: false, resumeNow: true } })).toEqual({
      kind: "resume",
      by: "operator",
    });
    expect(
      decidePaused({ ...at, now: 2_000, pending: { abandon: false, resumeNow: true } }),
    ).toEqual({ kind: "resume", by: "operator" });
  });

  it("resumes once the timer is due", () => {
    expect(decidePaused({ ...at, now: 1_500 })).toEqual({ kind: "resume", by: "timer" });
    expect(decidePaused({ ...at, now: 2_999 })).toEqual({ kind: "resume", by: "timer" });
  });

  it("sleeps to the timer, or to the deadline when it comes first", () => {
    expect(decidePaused(at)).toEqual({ kind: "sleep", ms: 500 });
    expect(decidePaused({ ...at, resumeAt: 4_000 })).toEqual({ kind: "sleep", ms: 2_000 });
  });
});
