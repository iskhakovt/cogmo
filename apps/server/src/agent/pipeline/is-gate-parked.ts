import type { Transactor } from "../../db/index.js";
import { pipelineGateKey } from "../../temporal/events.js";
import { type PipelineRunStore, parkedGateWaiter } from "./store/index.js";

export interface IsGateParkedDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRun">;
}

/**
 * Whether the run is still parked at `waiting_gate` on `gateKey` with `waiter`
 * its current waiter: that waiter's check before it reminds or emits the
 * timeout's resolution.
 */
export async function isGateParked(
  deps: IsGateParkedDeps,
  args: { runId: string; gateKey: string; waiter: number },
): Promise<boolean> {
  const run = await deps.runInTx((tx) => deps.runStore.getRun(tx, args.runId));
  return (
    run !== undefined &&
    pipelineGateKey(run.id, run.stageIndex, run.iteration) === args.gateKey &&
    parkedGateWaiter(run) === args.waiter
  );
}
