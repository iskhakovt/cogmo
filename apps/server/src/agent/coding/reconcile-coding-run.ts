/**
 * The `reconcileCodingRun` activity: what the lane's report of a coding run
 * that failed outside its designed channel writes (design/coding-delegation.md
 * → The lane's report). One transaction with two conditional writes and
 * `coding/task/failed` owed: the task at the trigger's exact pending state,
 * which the job never claimed, else at a live status under the reported
 * execution's token. Anything else is the run's exit, a successor or a
 * Cancel, and stays.
 */

import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildCodingTaskFailedEvent } from "../../temporal/events.js";
import { refusedOf } from "../../temporal/store/index.js";
import type { OwnedWriteDeps } from "./fail-owned-task.js";
import type { CodingRunFunction } from "./run-exit.js";
import type { TriggerState } from "./store/index.js";
import { maskTaskFailure } from "./task-failure.js";
import type { TaskFailure } from "./types.js";

const log = logger.child({ component: "coding.reconcile-run" });

export interface ReconcileCodingRunArgs {
  functionId: CodingRunFunction;
  jobId: string;
  /** The child's first execution's run id; null when it never started. */
  childRunId: string | null;
  /** The lane's failure reason. */
  reason: string;
  /** The run's phase, from its `coding_run_failed` failure; null when it carried none. */
  phase: string | null;
  taskId: string;
  /** The trigger's pass, for the fix and verify functions. */
  fixPass?: number;
  /** The trigger's stamp, for the execute function. */
  approvedAt?: string;
}

export type ReconcileVerdict =
  { kind: "failed_owned" } | { kind: "failed_at_trigger" } | { kind: "unchanged" };

export async function reconcileCodingRun(
  deps: OwnedWriteDeps,
  args: ReconcileCodingRunArgs,
): Promise<ReconcileVerdict> {
  const failure: TaskFailure = {
    reason: "run_terminated",
    detail: `${args.functionId} run ${args.jobId} ended: ${args.reason}${
      args.phase === null ? "" : ` in ${args.phase}`
    }`,
  };
  const masked = maskTaskFailure(failure);
  const trigger = triggerStateOf(args);
  const token = args.childRunId === null ? null : `${args.jobId}@${args.childRunId}`;
  // One snapshot for both writes: a claim committing after it conflicts with
  // the trigger write (40001), and the transactor's retry reads the claimed row.
  const { verdict, refused } = await deps.runInTx(async (tx) => {
    const verdict = await failInTx(tx);
    const recorded = await match(verdict)
      .with({ kind: "unchanged" }, async () => [])
      .with({ kind: "failed_at_trigger" }, { kind: "failed_owned" }, () =>
        deps.owedEvents
          .record(tx, [buildCodingTaskFailedEvent({ taskId: args.taskId, reason: masked.reason })])
          .then(refusedOf),
      )
      .exhaustive();
    return { verdict, refused: recorded };
  });
  if (refused.length > 0) log.error({ taskId: args.taskId, refused }, "task-failed refused");
  match(verdict)
    .with({ kind: "unchanged" }, () => undefined)
    .with({ kind: "failed_at_trigger" }, { kind: "failed_owned" }, () => void deps.relay.wake())
    .exhaustive();
  return verdict;

  /** The trigger's write first; a task the job claimed falls to the ownership write. */
  async function failInTx(tx: Transaction): Promise<ReconcileVerdict> {
    const atTrigger =
      trigger === null
        ? ({ kind: "not_at_trigger" } as const)
        : await deps.store.failTaskAtTrigger(tx, args.taskId, trigger, masked);
    return match(atTrigger)
      .returnType<Promise<ReconcileVerdict>>()
      .with({ kind: "failed" }, async () => ({ kind: "failed_at_trigger" }))
      .with({ kind: "not_at_trigger" }, () => failIfOwned(tx))
      .exhaustive();
  }

  async function failIfOwned(tx: Transaction): Promise<ReconcileVerdict> {
    if (token === null) return { kind: "unchanged" };
    const owned = await deps.store.failTaskIfOwned(tx, args.taskId, token, masked);
    return match(owned)
      .returnType<ReconcileVerdict>()
      .with({ kind: "failed" }, () => ({ kind: "failed_owned" }))
      .with({ kind: "ours" }, { kind: "left" }, { kind: "not_found" }, () => ({
        kind: "unchanged",
      }))
      .exhaustive();
  }
}

/** The pending state the job's trigger left the task at; null for an execute trigger with no stamp. */
function triggerStateOf(args: ReconcileCodingRunArgs): TriggerState | null {
  return match(args.functionId)
    .returnType<TriggerState | null>()
    .with("coding-task-start", () => ({ status: "queued" }))
    .with("coding-task-execute", () =>
      args.approvedAt === undefined
        ? null
        : { status: "awaiting_approval", approvedAt: new Date(args.approvedAt) },
    )
    .with("coding-task-execute-fix", () =>
      args.fixPass === undefined ? null : { status: "pending_fix", fixPass: args.fixPass },
    )
    .with("coding-task-verify", () => ({ status: "pending_verify", fixPass: args.fixPass ?? 0 }))
    .exhaustive();
}
