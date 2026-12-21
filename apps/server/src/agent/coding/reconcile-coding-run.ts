/**
 * The `reconcileCodingRun` activity: what the lane's report of a coding run
 * that failed outside its designed channel writes (design/coding-delegation.md
 * → The lane's report). Two arms, each one conditional write with
 * `coding/task/failed` owed: the task at a live status under the reported
 * execution's token, or at the trigger's exact pending state, which the job
 * never claimed. Anything else is the run's exit, a successor or a Cancel,
 * and stays.
 */

import { match } from "ts-pattern";
import { buildCodingTaskFailedEvent } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import { refusedOf } from "../../temporal/store/index.js";
import { failOwnedTask, type OwnedWriteDeps } from "./fail-owned-task.js";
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
  if (args.childRunId !== null) {
    const token = `${args.jobId}@${args.childRunId}`;
    const owned = await failOwnedTask(deps, { taskId: args.taskId, token }, failure);
    if (owned.kind === "failed") return { kind: "failed_owned" };
  }
  const trigger = triggerStateOf(args);
  if (trigger === null) return { kind: "unchanged" };
  const masked = maskTaskFailure(failure);
  const atTrigger = await deps.runInTx(async (tx) => {
    const written = await deps.store.failTaskAtTrigger(tx, args.taskId, trigger, masked);
    if (written.kind !== "failed") return { written, refused: [] };
    const recorded = await deps.owedEvents.record(tx, [
      buildCodingTaskFailedEvent({ taskId: args.taskId, reason: masked.reason }),
    ]);
    return { written, refused: refusedOf(recorded) };
  });
  if (atTrigger.refused.length > 0) {
    log.error({ taskId: args.taskId, refused: atTrigger.refused }, "task-failed refused");
  }
  if (atTrigger.written.kind !== "failed") return { kind: "unchanged" };
  void deps.relay.wake();
  return { kind: "failed_at_trigger" };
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
