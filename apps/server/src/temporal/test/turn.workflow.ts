/**
 * `turnWorkflow`'s body under test limits, for `handle-message.integration.test.ts`:
 * pauses of milliseconds, a one-minute ceiling from admission and three
 * pauses at most; and the same under a history bound low enough that a short
 * scripted turn continues as new.
 */

import {
  runTurn,
  TURN_LIMITS,
  type TurnCarry,
  type TurnLimits,
  type TurnWorkflowResult,
} from "../../agent/handle-message.workflow.js";
import type { FlowEventOf } from "../flow/types.js";

/** The test turn's pause limits. */
export const TEST_TURN_LIMITS: TurnLimits = {
  ...TURN_LIMITS,
  pauseCeilingMs: 60_000,
  pauseTimer: { initialMs: 200, maxMs: 800 },
  maxPauses: 3,
};

/** History events past which the continue-as-new test turn continues as new. */
const TEST_TURN_HISTORY_LIMIT = 25;

export async function turnPauseTestWorkflow(
  event: FlowEventOf<"turn/wake">,
  carried?: TurnCarry,
): Promise<TurnWorkflowResult> {
  return runTurn(event, carried ?? null, TEST_TURN_LIMITS);
}

export async function turnContinueAsNewTestWorkflow(
  event: FlowEventOf<"turn/wake">,
  carried?: TurnCarry,
): Promise<TurnWorkflowResult> {
  return runTurn(event, carried ?? null, {
    ...TEST_TURN_LIMITS,
    historyLimit: TEST_TURN_HISTORY_LIMIT,
  });
}
