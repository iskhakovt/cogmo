/**
 * A Temporal run's ownership claim (design/coding-delegation.md → Ownership):
 * the conditional `from → to` UPDATE of its claim, at the trigger's pass,
 * stamping the run's token. `stale` at the target under the same token is
 * this claim's own commit whose result was lost, so it reads `owned`; a
 * redelivery is a new execution with a new token, and loses.
 */

import type { TaskStoreDeps } from "./coding-run.js";
import type { RunOwner } from "./fail-owned-task.js";
import type { CodingTaskStatus } from "./store/index.js";
import { CLAIMS } from "./task-lifecycle.js";

export interface ClaimCodingTaskArgs extends RunOwner {
  claim: keyof typeof CLAIMS;
  /** The trigger's fix pass; the claim matches the row's `presubmit_fix_passes`. */
  fixPass?: number;
}

export type ClaimVerdict = { kind: "owned" } | { kind: "lost"; status: CodingTaskStatus | null };

export async function claimCodingTask(
  deps: TaskStoreDeps,
  args: ClaimCodingTaskArgs,
): Promise<ClaimVerdict> {
  const { from, to } = CLAIMS[args.claim];
  const transition = await deps.runInTx((tx) =>
    deps.store.transitionTaskStatus(tx, args.taskId, from, to, {
      claim: args.token,
      ...(args.fixPass !== undefined && { fixPasses: args.fixPass }),
    }),
  );
  if (transition.kind === "transitioned") return { kind: "owned" };
  if (transition.kind === "not_found") return { kind: "lost", status: null };
  const ours = transition.status === to && transition.claimedByRunId === args.token;
  return ours ? { kind: "owned" } : { kind: "lost", status: transition.status };
}
