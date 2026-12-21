/**
 * A Temporal run's ownership claim (design/coding-delegation.md → Ownership):
 * the conditional `from → to` UPDATE of its claim, at the trigger's pass,
 * stamping the run's token. `stale` at the target under the same token is
 * this claim's own commit whose result was lost, so it reads `owned`; a
 * redelivery is a new execution with a new token, and loses.
 */

import { match } from "ts-pattern";
import type { TaskStoreDeps } from "./coding-run.js";
import type { RunOwner } from "./fail-owned-task.js";
import type { CodingTaskForwardStatus, CodingTaskStatus } from "./store/index.js";

/** Each run's claim: the trigger's status, and the run's first live status. */
const CLAIMS = {
  plan: { from: "queued", to: "planning" },
  execute: { from: "awaiting_approval", to: "executing" },
  fix: { from: "pending_fix", to: "executing" },
  verify: { from: "pending_verify", to: "verifying" },
} as const satisfies Record<string, { from: CodingTaskStatus; to: CodingTaskForwardStatus }>;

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
  return match(transition)
    .returnType<ClaimVerdict>()
    .with({ kind: "transitioned" }, () => ({ kind: "owned" }))
    .with({ kind: "not_found" }, () => ({ kind: "lost", status: null }))
    .with({ kind: "stale", status: to, claimedByRunId: args.token }, () => ({ kind: "owned" }))
    .with({ kind: "stale" }, ({ status }) => ({ kind: "lost", status }))
    .exhaustive();
}
