/**
 * `boundary-waiter`: waits out a hold's timeout and resolves it as fresh
 * (design/transport/sessions.md → Boundary Hold). One run per hold, cancelled
 * by the hold's `conversation/boundary/resolved`.
 */

import { CancellationScope, log, proxyActivities, sleep } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { BoundaryActivities, ResolveAsFreshError } from "./activities.js";

const { resolveBoundaryAsFresh } = proxyActivities<BoundaryActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 5 },
});

export type BoundaryWaiterOutcome =
  | { resolved: true; conversationId: string; drainedInboundCount: number }
  | {
      resolved: false;
      reason: "already_resolved" | Exclude<ResolveAsFreshError["kind"], "boundary_not_found">;
    };

/**
 * The cancel is an optimization: whether the hold is still open is decided
 * inside the resolve's transaction, where a hold a tap or a command resolved
 * first is gone and comes back `boundary_not_found`. The resolve runs to its
 * verdict even when cancelled, since its own `boundary/resolved` cancels this
 * run.
 */
export async function boundaryWaiterWorkflow(
  event: FlowEventOf<"conversation/boundary/pending">,
): Promise<BoundaryWaiterOutcome> {
  const { boundaryId, channelId, platformAddress, timeoutMs } = event.data;
  await sleep(timeoutMs);
  const outcome = await CancellationScope.nonCancellable(() =>
    resolveBoundaryAsFresh({ boundaryId, channelId }),
  );
  if (outcome.ok) return { resolved: true, ...outcome.value };
  return match(outcome.error.kind)
    .with("boundary_not_found", () => ({
      resolved: false as const,
      reason: "already_resolved" as const,
    }))
    .with("identity_rejected", "conversation_not_found", "access_denied", (code) => {
      log.error("boundary waiter: fresh fallback failed", {
        boundaryId,
        channelId,
        platformAddress,
        code,
      });
      return { resolved: false as const, reason: code };
    })
    .exhaustive();
}
