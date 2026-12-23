/**
 * The pause arithmetic and decisions `turnWorkflow` makes (design/turn-workflow.md
 * → Pauses, Decide): the deadline, the timer, whether a pausing failure pauses,
 * and what a paused turn does at a wake. Workflow-safe: pure functions and
 * types only. Times are workflow-clock milliseconds.
 */

import { match } from "ts-pattern";
import type { TurnStatusValue } from "../store/schema.js";
import type { TurnControlState } from "./turn-control.js";

/** The pause timer: `initialMs` for the first pause, doubling per generation to `maxMs`. */
export interface PauseTimer {
  initialMs: number;
  maxMs: number;
}

/** The pause clock's end: `admittedAt` (`turns.created_at`, ISO) plus the ceiling. */
export function pauseDeadline(admittedAt: string, ceilingMs: number): number {
  return Date.parse(admittedAt) + ceilingMs;
}

/**
 * When pause `generation` (1 for the first) resumes:
 * `min(now + min(initialMs · 2^(generation − 1), maxMs), deadline)`.
 */
export function pauseResumeAt(
  now: number,
  generation: number,
  timer: PauseTimer,
  deadline: number,
): number {
  const wait = Math.min(timer.initialMs * 2 ** (generation - 1), timer.maxMs);
  return Math.min(now + wait, deadline);
}

/** What a pausing failure out of attempts does. */
export type PauseEntry =
  { kind: "pause"; generation: number } | { kind: "fail"; at: "deadline" | "max_pauses" };

/**
 * A pausing failure at `generation` (the turn's pauses so far): at or past
 * the deadline, or with `maxPauses` pauses taken, it fails the turn at once;
 * otherwise it pauses at the next generation.
 */
export function pauseEntry(at: {
  now: number;
  deadline: number;
  generation: number;
  maxPauses: number;
}): PauseEntry {
  if (at.now >= at.deadline) return { kind: "fail", at: "deadline" };
  if (at.generation >= at.maxPauses) return { kind: "fail", at: "max_pauses" };
  return { kind: "pause", generation: at.generation + 1 };
}

/** What a paused turn does at a wake, by `decidePaused`'s precedence. */
export type PausedDecision =
  | { kind: "terminal" }
  | { kind: "deadline" }
  | { kind: "abandon" }
  | { kind: "interrupt" }
  | { kind: "resume"; by: "operator" | "timer" }
  | { kind: "sleep"; ms: number };

/**
 * A paused turn's decision at a wake (design/turn-workflow.md → Decide), the
 * first that holds: the turn is terminal, ending the run with no write; the
 * deadline is reached, failing it with the pause reason; an abandon is
 * pending, failing it `operator`; an interrupt is recorded, stopping it; a
 * `resume_now` for this generation is pending, or the timer is due, resuming
 * it; otherwise sleep until the timer or the deadline, whichever is first, or
 * until a control or a signal arrives.
 */
export function decidePaused(at: {
  status: TurnStatusValue;
  now: number;
  resumeAt: number;
  deadline: number;
  pending: TurnControlState["pending"];
  interruptRequested: boolean;
}): PausedDecision {
  return match(at.status)
    .returnType<PausedDecision>()
    .with("completed", "interrupted", "failed", () => ({ kind: "terminal" }))
    .with("open", "paused", () => {
      if (at.now >= at.deadline) return { kind: "deadline" };
      if (at.pending.abandon) return { kind: "abandon" };
      if (at.interruptRequested) return { kind: "interrupt" };
      if (at.pending.resumeNow) return { kind: "resume", by: "operator" };
      if (at.now >= at.resumeAt) return { kind: "resume", by: "timer" };
      return { kind: "sleep", ms: Math.min(at.resumeAt, at.deadline) - at.now };
    })
    .exhaustive();
}
