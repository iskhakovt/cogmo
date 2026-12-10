/**
 * The fence for an activity attempt's commit, in milliseconds since the epoch
 * on this process's clock: half the attempt's `startToCloseTimeout` after it
 * starts here. An activity that does not heartbeat never learns the server
 * timed it out and runs on, so a write that must not land after its retry
 * checks this once it holds its lock. The server's clock starts the attempt
 * before this process receives it, so half the timeout leaves the other half
 * for dispatch latency and clock skew. Activity code only: workflow code never
 * imports this module.
 */

import { Context } from "@temporalio/activity";

export function attemptDeadline(): number {
  return Date.now() + Context.current().info.startToCloseTimeoutMs / 2;
}
