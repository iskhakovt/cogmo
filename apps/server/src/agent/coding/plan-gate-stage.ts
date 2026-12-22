/**
 * The plan's gate stage: `parkPlan`, the plan's hand-off, and
 * `notifyPlanFinalized`, the notice after it (design/coding-delegation.md →
 * Ownership).
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { buildCodingTaskPlanApprovedEvent } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import { refusedOf } from "../../temporal/store/index.js";
import type { TaskStoreDeps } from "./coding-run.js";
import { exitOfLeft, type OwnedWriteDeps, type RunOwner } from "./fail-owned-task.js";
import { planGateEmission } from "./plan-gate.js";
import type { PlanStreamHandle } from "./progress-stream.js";
import type { RunExit } from "./run-exit.js";
import { type CodingTaskRow, type CodingTaskStatus, leftRow } from "./store/index.js";

const log = logger.child({ component: "coding.plan-gate" });

/** Who clears a task's plan gate. */
export type Gate = "human_tap" | "profile_autoapprove" | "no_interactive_gate";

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
 * A repeat under the run's token whose earlier attempt committed returns that
 * park and writes nothing ({@link parkedEarlier}): the gate comes from the
 * row's stamp, since the profile may have changed since, and the relay is
 * woken, since the earlier attempt may have ended before it was.
 */
export async function parkPlan(
  deps: OwnedWriteDeps,
  args: RunOwner,
): Promise<Result<{ gate: Gate }, RunExit>> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  if (!task) throw new Error(`coding task not found: ${args.taskId}`);
  const resolved = await resolveGate(deps, task);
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
          ? { kind: "parked", gate: await parkedGate(tx), refused: [], wake: true }
          : { kind: "not_moved", exit: exitOfLeft(leftRow(row.status)) },
      )
      .with({ kind: "not_found" }, async (row) => ({ kind: "not_moved", exit: exitOfLeft(row) }))
      .with({ kind: "transitioned" }, () => clearGate(tx))
      .exhaustive();
  });
  return match(handOff)
    .returnType<Result<{ gate: Gate }, RunExit>>()
    .with({ kind: "not_moved" }, ({ exit }) => err(exit))
    .with({ kind: "parked" }, ({ gate, refused, wake }) => {
      if (refused.length > 0) log.error({ taskId: args.taskId, refused }, "plan-approved refused");
      if (wake) void deps.relay.wake();
      return ok({ gate });
    })
    .exhaustive();

  /** The stamp and `plan-approved` owed, when the gate clears in the run. */
  async function clearGate(tx: Transaction): Promise<HandOff> {
    return match(resolved)
      .returnType<Promise<HandOff>>()
      .with("human_tap", async (gate) => ({ kind: "parked", gate, refused: [], wake: false }))
      .with("profile_autoapprove", "no_interactive_gate", async (gate) => {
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
        return { kind: "parked", gate, refused: refusedOf(recorded), wake: true };
      })
      .exhaustive();
  }

  /** The gate an earlier attempt parked the task with, from the row's stamp. */
  async function parkedGate(tx: Transaction): Promise<Gate> {
    const parked = await deps.store.getTask(tx, args.taskId);
    if (!parked) throw new Error(`coding task not found: ${args.taskId}`);
    if (parked.planApprovedAt === null) return "human_tap";
    return match(parked.triggerSource)
      .returnType<Gate>()
      .with("user", () => "profile_autoapprove")
      .with("evolution", "signal_pipeline", () => "no_interactive_gate")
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
      gate: Gate;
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
    .with("evolution", "signal_pipeline", async () => "no_interactive_gate")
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
