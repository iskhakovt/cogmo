import { ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import {
  type StartNextGateWaiterDeps,
  startNextGateWaiter,
} from "../pipeline/start-next-gate-waiter.js";
import type { PipelineRunStore } from "../pipeline/store/index.js";
import type { CutoverBounds } from "./run-cutover.js";

export interface RearmGateWaitersDeps extends StartNextGateWaiterDeps {
  runStore: StartNextGateWaiterDeps["runStore"] & Pick<PipelineRunStore, "listRunsParkedAtGate">;
}

/**
 * The gate waiter's re-arm: moves every run parked at `waiting_gate` before
 * the cutover row from waiter 0, which the migration wrote, to waiter 1, whose
 * owed `pipeline/gate.pending` the relay publishes once the boot starts it.
 * That waiter runs the gate's full timeout and reminder count, and no second
 * keyboard is posted. A run past waiter 0, or no longer on the gate it was
 * listed at, is left alone, so a re-arm run twice starts one waiter.
 * Resolves to the number of waiters owed.
 */
export async function rearmGateWaiters(
  deps: RearmGateWaitersDeps,
  bounds: CutoverBounds,
): Promise<Result<number, DispatchError>> {
  const parked = await deps.runInTx((tx) =>
    deps.runStore.listRunsParkedAtGate(tx, { createdBefore: bounds.cutoverAt }),
  );
  let rearmed = 0;
  for (const { run } of parked) {
    const next = await startNextGateWaiter(deps, {
      runId: run.id,
      stageIndex: run.stageIndex,
      iteration: run.iteration,
      waiter: 0,
    });
    rearmed += match(next)
      .with({ kind: "moved" }, () => 1)
      .with({ kind: "superseded" }, ({ waiter }) => {
        logger.info({ runId: run.id, waiter }, "cutover: gate already re-armed");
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
