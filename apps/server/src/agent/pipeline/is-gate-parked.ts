import type { Transactor } from "../../db/index.js";
import { pipelineGateKey } from "../../inngest/events.js";
import type { PipelineRunStore } from "./store/index.js";

export interface IsGateParkedDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRun">;
}

/**
 * Whether the run is still parked at `waiting_gate` on `gateKey`: the gate
 * waiter's check before it reminds or emits the timeout's resolution.
 */
export async function isGateParked(
  deps: IsGateParkedDeps,
  args: { runId: string; gateKey: string },
): Promise<boolean> {
  const run = await deps.runInTx((tx) => deps.runStore.getRun(tx, args.runId));
  return (
    run?.status === "waiting_gate" &&
    pipelineGateKey(run.id, run.currentStage, run.iteration) === args.gateKey
  );
}
