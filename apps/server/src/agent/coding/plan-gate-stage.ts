/**
 * The plan's gate stage: `parkPlan`, the plan's hand-off, and
 * `notifyPlanFinalized`, the notice after it (design/coding-delegation.md →
 * Ownership).
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildCodingTaskPlanApprovedEvent } from "../../temporal/events.js";
import { refusedOf } from "../../temporal/store/index.js";
import type { TaskStoreDeps } from "./coding-run.js";
import { exitOfLeft, type OwnedWriteDeps, type RunOwner } from "./fail-owned-task.js";
import { planGateEmission } from "./plan-gate.js";
import type { PlanStreamHandle } from "./progress-stream.js";
import type { RunExit } from "./run-exit.js";
import { type CodingTaskRow, type CodingTaskStatus, leftRow } from "./store/index.js";

const log = logger.child({ component: "coding.plan-gate" });

/** Who clears a task's plan gate. */
type Gate = "human_tap" | "profile_autoapprove" | "no_interactive_gate";

/**
 * Every trigger parks the plan at `awaiting_approval`, and the execute run
 * stays the only writer of `executing`. What differs is who clears the gate:
 * the human's tap for a `user` task with autoapprove off; this hand-off for
 * autoapprove on, and for `evolution` / `signal_pipeline`, which have no
 * interactive gate (the PR merge is their human checkpoint).
 *
 * One transaction: `planning → awaiting_approval` under the run's token and,
 * when the gate clears here, the `plan_approved_at` stamp and
 * `plan-approved-<taskId>` owed. `approvedAt` is minted per attempt;
 * `planGateEmission` reuses a stamp already there.
 *
 * A repeat under the run's token whose earlier attempt committed returns its
 * success and writes nothing ({@link parkedEarlier}), whatever the profile's
 * mode reads by then. It wakes the relay, since the earlier attempt may have
 * ended before it did.
 */
export async function parkPlan(
  deps: OwnedWriteDeps,
  args: RunOwner,
): Promise<Result<"parked", RunExit>> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  if (!task) throw new Error(`coding task not found: ${args.taskId}`);
  const gate = await resolveGate(deps, task);
  const approvedAt = new Date();
  const handOff = await deps.runInTx(async (tx): Promise<HandOff> => {
    const moved = await deps.store.transitionTaskStatus(
      tx,
      args.taskId,
      "planning",
      "awaiting_approval",
      { claimant: args.token },
    );
    return match(moved)
      .returnType<Promise<HandOff>>()
      .with({ kind: "stale" }, async (row) =>
        parkedEarlier(row, args.token)
          ? { kind: "parked", refused: [], wake: true }
          : { kind: "not_moved", exit: exitOfLeft(leftRow(row.status)) },
      )
      .with({ kind: "not_found" }, async (row) => ({ kind: "not_moved", exit: exitOfLeft(row) }))
      .with({ kind: "transitioned" }, () => clearGate(tx))
      .exhaustive();
  });
  return match(handOff)
    .returnType<Result<"parked", RunExit>>()
    .with({ kind: "not_moved" }, ({ exit }) => err(exit))
    .with({ kind: "parked" }, ({ refused, wake }) => {
      if (refused.length > 0) log.error({ taskId: args.taskId, refused }, "plan-approved refused");
      if (wake) void deps.relay.wake();
      return ok("parked");
    })
    .exhaustive();

  /** The stamp and `plan-approved` owed, when the gate clears in the run. */
  async function clearGate(tx: Transaction): Promise<HandOff> {
    return match(gate)
      .returnType<Promise<HandOff>>()
      .with("human_tap", async () => ({ kind: "parked", refused: [], wake: false }))
      .with("profile_autoapprove", "no_interactive_gate", async () => {
        const approval = await deps.store.approvePlanIfPending(tx, args.taskId, approvedAt);
        const emission = planGateEmission(approval, approvedAt);
        // The transition above parked the task in this transaction.
        if (emission === null)
          throw new Error(`a parked task's gate did not clear: ${approval.kind}`);
        const recorded = await deps.owedEvents.record(tx, [
          buildCodingTaskPlanApprovedEvent({
            taskId: args.taskId,
            approvedAt: emission.approvedAt,
          }),
        ]);
        return { kind: "parked", refused: refusedOf(recorded), wake: true };
      })
      .exhaustive();
  }
}

/**
 * Whether a row that refused the move shows this run's own earlier park: at
 * `awaiting_approval` under its token, or past it under a successor's, whose
 * claim only the park admits. A row that ended under the run's token is the
 * run's to clean up, so it reads as left.
 */
function parkedEarlier(
  row: { status: CodingTaskStatus; claimedByRunId: string | null },
  token: string,
): boolean {
  const own = row.claimedByRunId === token;
  return match(row.status)
    .with("queued", "planning", () => false)
    .with("awaiting_approval", () => own)
    .with(
      P.union(
        "executing",
        "pending_verify",
        "verifying",
        "pending_fix",
        "pushed",
        "pr_open",
        "failed",
        "cancelled",
      ),
      () => !own && row.claimedByRunId !== null,
    )
    .exhaustive();
}

type HandOff =
  | { kind: "not_moved"; exit: RunExit }
  | {
      kind: "parked";
      refused: ReturnType<typeof refusedOf>;
      /** Whether the park owes `plan-approved`, or an earlier attempt's may. */
      wake: boolean;
    };

/**
 * Exhaustive over `coding_trigger_source`: a new member is a compile error
 * rather than a default into the ungated arm, which would hand it an
 * unattended `--permission-mode bypassPermissions` session.
 */
async function resolveGate(deps: TaskStoreDeps, task: CodingTaskRow): Promise<Gate> {
  return match(task.triggerSource)
    .returnType<Promise<Gate>>()
    .with("user", async () => {
      const mode = await deps.runInTx((tx) =>
        deps.store.getCodingAutoapproveModeForTask(tx, task.id),
      );
      return mode === "on" ? "profile_autoapprove" : "human_tap";
    })
    .with("evolution", "signal_pipeline", "skill_draft", async () => "no_interactive_gate")
    .exhaustive();
}

export interface NotifyPlanFinalizedDeps extends TaskStoreDeps {
  planStream(taskId: string): PlanStreamHandle;
}

/**
 * The plan's notice after its hand-off, the plan and its approval read from
 * the row: an approved plan shows no keyboard. A failed delivery is logged:
 * the task is parked.
 */
export async function notifyPlanFinalized(
  deps: NotifyPlanFinalizedDeps,
  args: { taskId: string },
): Promise<void> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  if (!task?.plan) {
    log.warn({ taskId: args.taskId }, "plan finalized with no plan on the row");
    return;
  }
  await deps
    .planStream(args.taskId)
    .finalize(task.plan, { autoApproved: task.planApprovedAt !== null })
    .catch((streamErr: unknown) => {
      log.warn({ err: streamErr, taskId: args.taskId }, "plan finalize notification failed");
    });
}
