/**
 * `cogmo pipeline resume`: restart the timeout and reminders of the gate a run
 * is parked on (design/stage-workflow.md → `cogmo pipeline resume <run-id>`).
 * The gate and its waiter are read once, before the transaction that moves
 * them, so a run that has moved since is reported and left alone.
 */

import { type StartNextGateWaiterDeps, startNextGateWaiter } from "./start-next-gate-waiter.js";
import { type NextGateWaiter, type PipelineRunStore, parkedGateWaiter } from "./store/index.js";

export interface ResumePipelineRunDeps extends StartNextGateWaiterDeps {
  runStore: StartNextGateWaiterDeps["runStore"] & Pick<PipelineRunStore, "getRun">;
}

export async function resumePipelineRun(
  deps: ResumePipelineRunDeps,
  args: { runId: string },
): Promise<NextGateWaiter> {
  const run = await deps.runInTx((tx) => deps.runStore.getRun(tx, args.runId));
  if (run === undefined) return { kind: "not_found" };
  const waiter = parkedGateWaiter(run);
  if (waiter === null) return { kind: "not_parked", status: run.status };
  const { stageIndex, iteration } = run;
  return startNextGateWaiter(deps, { runId: run.id, stageIndex, iteration, waiter });
}
