/**
 * `boundary-janitor`: each minute, resolves as fresh every hold left open past
 * its expiry and the grace period (design/transport/sessions.md → Recovery).
 * It covers a hold whose `boundary/pending` was never sent, a resolve that
 * committed and died before its emits, and a waiter that failed.
 *
 * One attempt per activity: a failure before a resolve commits leaves the row
 * for the next tick. A failure of the `inbound/arrived` send after the commit
 * is not recovered this way: the row is gone, so the buffered messages stay
 * drained and unannounced (todo.md → Scheduling). The Schedule's overlap
 * policy keeps two runs from scanning at once.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { CronArgs } from "../../temporal/flow/types.js";
import type { BoundaryActivities } from "./activities.js";

const { listExpiredBoundaries, resolveBoundaryAsFresh } = proxyActivities<BoundaryActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

export async function boundaryJanitorWorkflow(
  _args: CronArgs,
): Promise<{ resolved: number; scanned: number }> {
  const expired = await listExpiredBoundaries();
  let resolved = 0;
  for (const hold of expired) {
    const outcome = await resolveBoundaryAsFresh(hold);
    if (outcome.ok) {
      resolved += 1;
      continue;
    }
    match(outcome.error.kind)
      // A waiter or a tap resolved it between the scan and the resolve.
      .with("boundary_not_found", () => undefined)
      .with("identity_rejected", "conversation_not_found", "access_denied", (code) =>
        log.warn("boundary-janitor: resolve failed", { boundaryId: hold.boundaryId, code }),
      )
      .exhaustive();
  }
  if (resolved > 0) {
    log.info("boundary-janitor: cleaned up orphan holds", { resolved, scanned: expired.length });
  }
  return { resolved, scanned: expired.length };
}
