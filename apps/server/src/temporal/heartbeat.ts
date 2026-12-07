/**
 * Runs an activity's long work with a heartbeat (.agents/rules/temporal.md →
 * Activities → Long work heartbeats): one on entry and one every
 * `HEARTBEAT_INTERVAL_MS` until the work settles, so a dead worker shows at
 * the activity's `heartbeatTimeout` rather than its `startToCloseTimeout`.
 * The work gets the activity's cancellation signal, which aborts when the
 * workflow cancels the activity or the server times it out; work that takes
 * no signal runs to its end and the cancel lands when it returns. Activity
 * code only: workflow code never imports this module.
 */

import { Context } from "@temporalio/activity";

/** A heartbeating activity's `heartbeatTimeout` is several of these. */
const HEARTBEAT_INTERVAL_MS = 10_000;

export async function heartbeating<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const context = Context.current();
  context.heartbeat();
  const timer = setInterval(() => context.heartbeat(), HEARTBEAT_INTERVAL_MS);
  try {
    return await work(context.cancellationSignal);
  } finally {
    clearInterval(timer);
  }
}
