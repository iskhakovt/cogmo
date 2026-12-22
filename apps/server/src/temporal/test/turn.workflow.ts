/**
 * `turnWorkflow`'s body under test limits, for `handle-message.integration.test.ts`:
 * pauses of milliseconds, a one-minute ceiling from admission and three
 * pauses at most; the same under a history bound low enough that a short
 * scripted turn continues as new; and, for the controls, a pause timer of a
 * minute, which only a control ends early within a test's time, with and
 * without that history bound.
 */

import {
  TURN_LIMITS,
  type TurnCarry,
  type TurnLimits,
} from "../../agent/handle-message/turn-body.js";
import { runTurn, type TurnWorkflowResult } from "../../agent/handle-message.workflow.js";
import type { FlowEventOf } from "../flow/types.js";

/** The test turn's pause limits. */
export const TEST_TURN_LIMITS: TurnLimits = {
  ...TURN_LIMITS,
  pauseCeilingMs: 60_000,
  pauseTimer: { initialMs: 200, maxMs: 800 },
  maxPauses: 3,
};

/** History events past which the continue-as-new test turn continues as new. */
export const TEST_TURN_HISTORY_LIMIT = 25;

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

/** The control tests' limits: the timer outlasts the test, so a resume is the control's. */
export const TEST_CONTROL_LIMITS: TurnLimits = {
  ...TEST_TURN_LIMITS,
  pauseCeilingMs: 10 * 60_000,
  pauseTimer: { initialMs: 60_000, maxMs: 60_000 },
};

export async function turnControlTestWorkflow(
  event: FlowEventOf<"turn/wake">,
  carried?: TurnCarry,
): Promise<TurnWorkflowResult> {
  return runTurn(event, carried ?? null, TEST_CONTROL_LIMITS);
}

export async function turnControlContinueAsNewTestWorkflow(
  event: FlowEventOf<"turn/wake">,
  carried?: TurnCarry,
): Promise<TurnWorkflowResult> {
  return runTurn(event, carried ?? null, {
    ...TEST_CONTROL_LIMITS,
    historyLimit: TEST_TURN_HISTORY_LIMIT,
  });
}
