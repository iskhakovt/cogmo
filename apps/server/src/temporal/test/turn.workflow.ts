/**
 * `turnWorkflow`'s body under a history bound low enough that a short
 * scripted turn continues as new, for `handle-message.integration.test.ts`.
 */

import {
  runTurn,
  type TurnCarry,
  type TurnWorkflowResult,
} from "../../agent/handle-message.workflow.js";
import type { FlowEventOf } from "../flow/types.js";

/** History events past which the test turn continues as new. */
export const TEST_TURN_HISTORY_LIMIT = 25;

export async function turnContinueAsNewTestWorkflow(
  event: FlowEventOf<"turn/wake">,
  carried?: TurnCarry,
): Promise<TurnWorkflowResult> {
  return runTurn(event, carried ?? null, { historyLimit: TEST_TURN_HISTORY_LIMIT });
}
