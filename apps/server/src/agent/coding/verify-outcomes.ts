/**
 * The `readVerifyHandOff` activity: for a verify run whose hand-back to a fix
 * pass, advance to `pushed` or `pr_open` record lost its result or left it
 * without ownership, whether that write committed and, if not, where the task
 * went, both from one read of the row (design/coding-delegation.md → The
 * workflows → `exit`). A retry reads afresh, and each read is self-consistent.
 */

import { match, P } from "ts-pattern";
import type { TaskStoreDeps } from "./coding-run.js";
import type { HandOffDisposition } from "./execute-outcomes.js";
import type { RunOwner } from "./fail-owned-task.js";
import { type CodingTaskRow, isTerminalCodingTaskStatus } from "./store/index.js";

export interface ReadVerifyHandOffArgs extends RunOwner {
  /** The run's pass, from its trigger. */
  fixPass: number;
  /** The write the run was making: the hand-back, the advance to `pushed`, or the PR's record. */
  handOff: "pending_fix" | "pushed" | "pr_open";
}

export async function readVerifyHandOff(
  deps: TaskStoreDeps,
  args: ReadVerifyHandOffArgs,
): Promise<HandOffDisposition> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  // The run's claim read the row; with none, nothing is left to clean up.
  return task === undefined ? "moved" : dispositionOf(task, args);
}

/**
 * Once the run claimed `verifying`, `pending_fix`, or a successor's claim at
 * a later pass, is reachable only through this pass's hand-back, and
 * `pushed` or `pr_open` under the run's token only through its own advance
 * or record. A terminal
 * row a successor claimed is the successor's; one the run still claims ended
 * before any successor took it, and is the run's to clean up.
 */
function dispositionOf(
  task: Pick<CodingTaskRow, "status" | "claimedByRunId" | "presubmitFixPasses">,
  args: ReadVerifyHandOffArgs,
): HandOffDisposition {
  const own = task.claimedByRunId === args.token;
  const laterPass = !own && task.presubmitFixPasses > args.fixPass;
  const notHandedOff = (): HandOffDisposition =>
    isTerminalCodingTaskStatus(task.status) ? "ended" : "moved";
  return match(args.handOff)
    .returnType<HandOffDisposition>()
    .with("pending_fix", () =>
      match(task.status)
        .returnType<HandOffDisposition>()
        .with("pending_fix", () => "handed_off")
        .with(P.union("executing", "pending_verify", "verifying", "pushed", "pr_open"), () =>
          laterPass ? "handed_off" : "moved",
        )
        .with(P.union("failed", "cancelled"), () => (own ? "ended" : "handed_off"))
        .with(P.union("queued", "planning", "awaiting_approval"), notHandedOff)
        .exhaustive(),
    )
    .with("pushed", () =>
      match(task.status)
        .returnType<HandOffDisposition>()
        .with("pushed", () => (own ? "handed_off" : "moved"))
        .with(P.union("failed", "cancelled"), () => (own ? "ended" : "moved"))
        .with(
          P.union(
            "queued",
            "planning",
            "awaiting_approval",
            "executing",
            "pending_verify",
            "verifying",
            "pending_fix",
            "pr_open",
          ),
          () => "moved",
        )
        .exhaustive(),
    )
    .with("pr_open", () =>
      match(task.status)
        .returnType<HandOffDisposition>()
        .with("pr_open", () => (own ? "handed_off" : "moved"))
        .with(P.union("failed", "cancelled"), () => (own ? "ended" : "moved"))
        .with(
          P.union(
            "queued",
            "planning",
            "awaiting_approval",
            "executing",
            "pending_verify",
            "verifying",
            "pending_fix",
            "pushed",
          ),
          () => "moved",
        )
        .exhaustive(),
    )
    .exhaustive();
}
