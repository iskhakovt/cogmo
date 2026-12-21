/**
 * The plan's gate stage: `parkPlan`, the plan's hand-off, and
 * `notifyPlanFinalized`, the notice after it (design/coding-delegation.md →
 * Ownership).
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { buildCodingTaskPlanApprovedEvent } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import { refusedOf } from "../../temporal/store/index.js";
import type { TaskStoreDeps } from "./coding-run.js";
import { exitOfLeft, type OwnedWriteDeps, type RunOwner } from "./fail-owned-task.js";
import { planGateEmission } from "./plan-gate.js";
import type { PlanStreamHandle } from "./progress-stream.js";
import type { RunExit } from "./run-exit.js";
import { type CodingTaskRow, isTerminalCodingTaskStatus } from "./store/index.js";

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
 */
export async function parkPlan(
  deps: OwnedWriteDeps,
  args: RunOwner,
): Promise<Result<{ gate: Gate }, RunExit>> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  if (!task) throw new Error(`coding task not found: ${args.taskId}`);
  const gate = await resolveGate(deps, task);
  const approvedAt = new Date();
  const handOff = await deps.runInTx(async (tx) => {
    const moved = await deps.store.transitionTaskStatus(
      tx,
      args.taskId,
      "planning",
      "awaiting_approval",
      { claimant: args.token },
    );
    if (moved.kind !== "transitioned") return { kind: "not_moved" as const, moved };
    if (gate === "human_tap") return { kind: "parked" as const, owed: false, refused: [] };
    const approval = await deps.store.approvePlanIfPending(tx, args.taskId, approvedAt);
    const emission = planGateEmission(approval, approvedAt);
    // The transition above parked the task in this transaction.
    if (emission === null) throw new Error(`a parked task's gate did not clear: ${approval.kind}`);
    const recorded = await deps.owedEvents.record(tx, [
      buildCodingTaskPlanApprovedEvent({ taskId: args.taskId, approvedAt: emission.approvedAt }),
    ]);
    return { kind: "parked" as const, owed: true, refused: refusedOf(recorded) };
  });
  if (handOff.kind === "not_moved") {
    return err(
      match(handOff.moved)
        .returnType<RunExit>()
        .with({ kind: "stale" }, ({ status }) =>
          exitOfLeft({
            kind: "left",
            via: isTerminalCodingTaskStatus(status) ? "ended" : "moved",
            status,
          }),
        )
        .with({ kind: "not_found" }, (row) => exitOfLeft(row))
        .exhaustive(),
    );
  }
  if (handOff.refused.length > 0) {
    log.error({ taskId: args.taskId, refused: handOff.refused }, "plan-approved refused");
  }
  if (handOff.owed) void deps.relay.wake();
  return ok({ gate });
}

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
 * The plan's notice after its hand-off, the plan read from the row.
 * `autoApproved` tells the renderer the gate cleared in the run, so it shows
 * no keyboard. A failed delivery is logged: the task is parked.
 */
export async function notifyPlanFinalized(
  deps: NotifyPlanFinalizedDeps,
  args: { taskId: string; autoApproved: boolean },
): Promise<void> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  if (!task?.plan) {
    log.warn({ taskId: args.taskId }, "plan finalized with no plan on the row");
    return;
  }
  await deps
    .planStream(args.taskId)
    .finalize(task.plan, { autoApproved: args.autoApproved })
    .catch((streamErr: unknown) => {
      log.warn({ err: streamErr, taskId: args.taskId }, "plan finalize notification failed");
    });
}
