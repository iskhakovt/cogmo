import type { Transaction } from "../../db/index.js";
import { TERMINAL, type TurnStore } from "../store/turns.js";
import type { StageRunState } from "./store/stage-runs.js";

/**
 * Whether the stage job `workflowId` is spent (design/stage-workflow.md → Run
 * ownership): its own turn is terminal and isn't the one the run's checkpoint
 * names, so the run has moved past it or its stage was restarted. A job that
 * opened no turn isn't.
 */
export async function isSpentJob(
  tx: Transaction,
  turnStore: Pick<TurnStore, "findTurnByExecutionKey">,
  run: Pick<StageRunState, "turnId">,
  workflowId: string,
): Promise<boolean> {
  const own = await turnStore.findTurnByExecutionKey(tx, workflowId);
  return own !== undefined && TERMINAL[own.status] && own.id !== run.turnId;
}
