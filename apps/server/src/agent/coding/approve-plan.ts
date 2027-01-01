import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildCodingTaskPlanApprovedEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import { planGateEmission } from "./plan-gate.js";
import type { ApprovePlanResult, CodingStore, CodingTaskStatus } from "./store/index.js";
import { checkTaskOwner, type TaskOwnerError, type TaskOwnerStores } from "./task-owner.js";

const log = logger.child({ component: "coding.approve-plan" });

export interface ApprovePlanDeps extends TaskOwnerStores {
  runInTx: Transactor;
  codingStore: Pick<CodingStore, "getTask" | "approvePlanIfPending">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

export type ApprovePlanError =
  | TaskOwnerError
  | { kind: "already_approved" }
  /** The task isn't waiting for an approval. */
  | { kind: "not_pending"; status: CodingTaskStatus };

/**
 * The owner approves a task's plan. The task names the plan: a task has one,
 * written before it parks (design/coding-delegation.md → Plan gate).
 *
 * One transaction checks the owner and the status, stamps `plan_approved_at`
 * and owes `coding/task/plan-approved`. A repeat is `already_approved` and
 * changes nothing, but owes the event again with the first stamp
 * (`planGateEmission`).
 */
export async function approvePlan(
  deps: ApprovePlanDeps,
  { taskId, userId }: { taskId: string; userId: string },
): Promise<Result<void, ApprovePlanError>> {
  const approvedAt = new Date();
  const decided = await deps.runInTx(async (tx) => {
    const owner = await checkTaskOwner(tx, deps, { taskId, userId });
    if (owner.isErr()) return err(owner.error);
    const approval = await deps.codingStore.approvePlanIfPending(tx, taskId, approvedAt);
    const emission = planGateEmission(approval, approvedAt);
    if (emission === null) return ok({ approval, refused: [] });
    const recorded = await deps.owedEvents.record(tx, [
      buildCodingTaskPlanApprovedEvent({ taskId, approvedAt: emission.approvedAt }),
    ]);
    return ok({ approval, refused: refusedOf(recorded) });
  });
  if (decided.isErr()) return err(decided.error);
  const { approval, refused } = decided.value;
  if (refused.length > 0) log.error({ taskId, refused }, "plan-approved refused");
  // After the commit, so the relay finds the owed trigger.
  void deps.relay.wake();
  return match<ApprovePlanResult, Result<void, ApprovePlanError>>(approval)
    .with({ kind: "approved" }, () => ok(undefined))
    .with({ kind: "already_approved" }, () => err({ kind: "already_approved" }))
    .with({ kind: "not_pending" }, ({ status }) => err({ kind: "not_pending", status }))
    .with({ kind: "not_found" }, () => err({ kind: "not_found" }))
    .exhaustive();
}
