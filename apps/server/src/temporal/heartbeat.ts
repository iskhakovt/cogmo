/**
 * Runs an activity's long work with a heartbeat (.agents/rules/temporal.md →
 * Activities → Long work heartbeats): one on entry and one every `intervalMs`
 * (10 s when the call names none) until the work settles, so a dead worker
 * shows at the activity's `heartbeatTimeout` rather than its
 * `startToCloseTimeout`. The work gets the activity's cancellation signal,
 * which aborts when the workflow cancels the activity or the server times it
 * out; work that takes no signal runs to its end and the cancel lands when it
 * returns.
 *
 * Each attempt's beats are recorded on its `Context`, across every
 * `heartbeating` call the attempt makes, concurrent or one after another:
 * their count and the longest gap, between two consecutive beats or from the
 * last beat to a call's settlement. A stalled event loop delays the timer, so
 * the gap measures the stall; `logActivityAttempts` puts the record on the
 * attempt's end line. Activity code only: workflow code never imports this
 * module.
 */

import { Context } from "@temporalio/activity";

/** The interval of a call that names none; its activity's `heartbeatTimeout` is several of these. */
const HEARTBEAT_INTERVAL_MS = 10_000;

/** The longest delay Node's timers keep; a longer one, like a non-positive one, fires after 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** @public The turn's activities pass their interval from build step 5. */
export interface HeartbeatOptions {
  /** Time between beats: a finite number of milliseconds above zero. */
  intervalMs: number;
}

/** One attempt's beats: how many, and the longest gap between two or from the last to a settlement. */
export interface BeatRecord {
  beats: number;
  maxBeatGapMs: number;
}

interface BeatState {
  beats: number;
  lastBeatAt: number;
  maxBeatGapMs: number;
}

// Keyed by the attempt's `Context`, which the worker creates per attempt and hands both to the
// activity and to its interceptors; an entry goes with its attempt.
const states = new WeakMap<Context, BeatState>();

/** The beats `heartbeating` has recorded for the attempt `context` runs. */
export function beatRecordOf(context: Context): Readonly<BeatRecord> | undefined {
  const state = states.get(context);
  return state === undefined
    ? undefined
    : { beats: state.beats, maxBeatGapMs: Math.round(state.maxBeatGapMs) };
}

export async function heartbeating<T>(
  work: (signal: AbortSignal) => Promise<T>,
  options?: HeartbeatOptions,
): Promise<T> {
  const intervalMs = options?.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError(
      `heartbeat interval must be in (0, ${MAX_TIMER_DELAY_MS}] ms: ${intervalMs}`,
    );
  }
  const context = Context.current();
  const beat = (): void => {
    const now = performance.now();
    const state = states.get(context);
    if (state === undefined) {
      states.set(context, { beats: 1, lastBeatAt: now, maxBeatGapMs: 0 });
    } else {
      state.maxBeatGapMs = Math.max(state.maxBeatGapMs, now - state.lastBeatAt);
      state.beats += 1;
      state.lastBeatAt = now;
    }
    context.heartbeat();
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  try {
    return await work(context.cancellationSignal);
  } finally {
    clearInterval(timer);
    // A settlement closes the gap since the last beat; it is no beat itself.
    const state = states.get(context);
    if (state !== undefined) {
      state.maxBeatGapMs = Math.max(state.maxBeatGapMs, performance.now() - state.lastBeatAt);
    }
  }
}
