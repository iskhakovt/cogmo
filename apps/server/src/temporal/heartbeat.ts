/**
 * Runs an activity's long work with a heartbeat (.agents/rules/temporal.md →
 * Activities → Long work heartbeats): one on entry and one every
 * `intervalMs` (10 s when the call names none) until the work settles, so a
 * dead worker shows at the activity's `heartbeatTimeout` rather than its
 * `startToCloseTimeout`. The work gets the activity's cancellation signal,
 * which aborts when the
 * workflow cancels the activity or the server times it out; work that takes
 * no signal runs to its end and the cancel lands when it returns.
 *
 * Each attempt's beats are recorded on its `Context`: their count and the
 * longest gap, between two beats or from the last beat to the work's
 * settlement. A stalled event loop delays the timer, so the gap measures the
 * stall; `logActivityAttempts` puts the record on the attempt's end line.
 * Activity code only: workflow code never imports this module.
 */

import { Context } from "@temporalio/activity";

/** The interval of a call that names none; its activity's `heartbeatTimeout` is several of these. */
const HEARTBEAT_INTERVAL_MS = 10_000;

/** @public The turn's activities pass their interval from build step 5. */
export interface HeartbeatOptions {
  /** Time between beats. */
  intervalMs: number;
}

/** One attempt's beats: how many, and the longest gap between two or from the last to settlement. */
export interface BeatRecord {
  beats: number;
  maxBeatGapMs: number;
}

// Keyed by the attempt's `Context`, which the worker creates per attempt and hands both to the
// activity and to its interceptors; an entry goes with its attempt.
const records = new WeakMap<Context, BeatRecord>();

/** The beats `heartbeating` recorded for the attempt `context` runs, once its work has settled. */
export function beatRecordOf(context: Context): Readonly<BeatRecord> | undefined {
  const record = records.get(context);
  return record === undefined ? undefined : { ...record };
}

export async function heartbeating<T>(
  work: (signal: AbortSignal) => Promise<T>,
  options?: HeartbeatOptions,
): Promise<T> {
  const context = Context.current();
  context.heartbeat();
  let beats = 1;
  let lastBeatAt = performance.now();
  let maxBeatGapMs = 0;
  const beat = (): void => {
    const now = performance.now();
    maxBeatGapMs = Math.max(maxBeatGapMs, now - lastBeatAt);
    beats += 1;
    lastBeatAt = now;
    context.heartbeat();
  };
  const timer = setInterval(beat, options?.intervalMs ?? HEARTBEAT_INTERVAL_MS);
  try {
    return await work(context.cancellationSignal);
  } finally {
    clearInterval(timer);
    maxBeatGapMs = Math.max(maxBeatGapMs, performance.now() - lastBeatAt);
    // Work that heartbeats twice in one attempt adds to the record it already has.
    const earlier = records.get(context);
    records.set(context, {
      beats: (earlier?.beats ?? 0) + beats,
      maxBeatGapMs: Math.round(Math.max(earlier?.maxBeatGapMs ?? 0, maxBeatGapMs)),
    });
  }
}
