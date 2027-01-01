import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import {
  type CodingStore,
  type CodingTaskStatus,
  isTerminalCodingTaskStatus,
} from "./store/index.js";
import { checkTaskOwner, type TaskOwnerError, type TaskOwnerStores } from "./task-owner.js";
import type { CodingTaskCancelReason } from "./types.js";

export interface CancelCodingTaskDeps {
  runInTx: Transactor;
  codingStore: CodingStore;
}

export type CancelCodingTaskError =
  { kind: "already_terminal"; status: CodingTaskStatus } | { kind: "not_found" };

/**
 * Cancel a task that has not ended, which frees its repo's admission slot. A
 * run holding the task finds it cancelled at its next conditional transition
 * and reclaims what it holds; a task no run holds is skipped by the next
 * claim, and at `awaiting_approval`, `pending_verify` or `pending_fix` its
 * bind-mount worktree stays (design/coding-delegation.md → Task lifecycle).
 */
export async function cancelCodingTask(
  deps: CancelCodingTaskDeps,
  args: { taskId: string; reason: CodingTaskCancelReason },
): Promise<Result<void, CancelCodingTaskError>> {
  return deps.runInTx((tx) => cancelTask(tx, deps.codingStore, args));
}

/** Once approved, a plan's task is no longer its question's to end. */
export type DeclinePlanError =
  CancelCodingTaskError | TaskOwnerError | { kind: "already_approved" };

/**
 * The owner ends a task by its plan's Revise or Cancel, while the plan isn't
 * approved: another chat can still show the buttons after that.
 */
export async function declinePlan(
  deps: TaskOwnerStores & CancelCodingTaskDeps,
  args: { taskId: string; userId: string; reason: CodingTaskCancelReason },
): Promise<Result<void, DeclinePlanError>> {
  return deps.runInTx(async (tx) => {
    const owner = await checkTaskOwner(tx, deps, args);
    if (owner.isErr()) return err(owner.error);
    // An approval that commits after this read fails the cancel's write, and the transaction runs again.
    const task = await deps.codingStore.getTask(tx, args.taskId);
    if (task && task.planApprovedAt !== null && !isTerminalCodingTaskStatus(task.status)) {
      return err({ kind: "already_approved" });
    }
    return cancelTask(tx, deps.codingStore, args);
  });
}

async function cancelTask(
  tx: Transaction,
  codingStore: Pick<CodingStore, "cancelTaskIfActive">,
  { taskId, reason }: { taskId: string; reason: CodingTaskCancelReason },
): Promise<Result<void, CancelCodingTaskError>> {
  return match(await codingStore.cancelTaskIfActive(tx, taskId, reason))
    .returnType<Result<void, CancelCodingTaskError>>()
    .with({ kind: "cancelled" }, () => ok(undefined))
    .with({ kind: "already_terminal" }, ({ status }) => err({ kind: "already_terminal", status }))
    .with({ kind: "not_found" }, () => err({ kind: "not_found" }))
    .exhaustive();
}
