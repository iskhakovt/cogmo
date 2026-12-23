import { ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import {
  type StartNextGateWaiterDeps,
  startNextGateWaiter,
} from "../pipeline/start-next-gate-waiter.js";
import { type PipelineRunStore, parkedGateWaiter } from "../pipeline/store/index.js";
import type { Handover } from "./handover.js";

export interface RearmGateWaitersDeps extends StartNextGateWaiterDeps {
  runStore: StartNextGateWaiterDeps["runStore"] & Pick<PipelineRunStore, "listRunsParkedAtGate">;
}

/**
 * The gate waiter's re-arm: moves every run parked at `waiting_gate` before
 * the handover from its waiter to the next, whose owed `pipeline/gate.pending`
 * the relay publishes once the boot starts it. That waiter runs the gate's
 * full timeout and reminder count, and no second keyboard is posted. A second
 * pass moves the gate once more, and the waiter it replaces stops at its next
 * check. A run no longer on the gate or the waiter it was listed at is left
 * alone. Resolves to the number of waiters owed.
 */
export async function rearmGateWaiters(
  deps: RearmGateWaitersDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const parked = await deps.runInTx((tx) =>
    deps.runStore.listRunsParkedAtGate(tx, { createdBefore: handover.createdAt }),
  );
  let rearmed = 0;
  for (const { run } of parked) {
    const waiter = parkedGateWaiter(run);
    // chk_pipeline_runs_stage_phase gives every `waiting_gate` run its waiter.
    if (waiter === null) throw new Error(`run ${run.id} is parked and names no waiter`);
    const next = await startNextGateWaiter(deps, {
      runId: run.id,
      stageIndex: run.stageIndex,
      iteration: run.iteration,
      waiter,
    });
    rearmed += match(next)
      .with({ kind: "moved" }, () => 1)
      .with({ kind: "superseded" }, (moved) => {
        logger.info({ runId: run.id, waiter: moved.waiter }, "cutover: gate moved meanwhile");
        return 0;
      })
      .with({ kind: "gate_moved" }, { kind: "not_parked" }, { kind: "not_found" }, ({ kind }) => {
        logger.info({ runId: run.id, outcome: kind }, "cutover: run left its gate");
        return 0;
      })
      .exhaustive();
  }
  return ok(rearmed);
}
