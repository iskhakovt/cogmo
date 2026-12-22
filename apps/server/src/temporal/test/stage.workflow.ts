/**
 * `pipelineStageWorkflow`'s body under test limits, for
 * `stage-runner.integration.test.ts`: the test turn's pauses, and waits of
 * milliseconds on an origin turn and on a held conversation; and the same
 * under a history bound low enough that a short scripted stage continues as new.
 */

import type { TurnCarry } from "../../agent/handle-message/turn-body.js";
import {
  runStage,
  type StageLimits,
  type StageOutcome,
} from "../../agent/pipeline/stage-runner.workflow.js";
import type { FlowEventOf } from "../flow/types.js";
import { TEST_TURN_HISTORY_LIMIT, TEST_TURN_LIMITS } from "./turn.workflow.js";

const TEST_STAGE_LIMITS: StageLimits = {
  turn: TEST_TURN_LIMITS,
  originReads: 3,
  originPollMs: 200,
  heldWaits: 20,
  heldPollMs: 200,
};

export async function stageShortWaitsTestWorkflow(
  event: FlowEventOf<"pipeline/stage.due">,
  carried?: TurnCarry,
): Promise<StageOutcome> {
  return runStage(event, carried ?? null, TEST_STAGE_LIMITS);
}

export async function stageContinueAsNewTestWorkflow(
  event: FlowEventOf<"pipeline/stage.due">,
  carried?: TurnCarry,
): Promise<StageOutcome> {
  return runStage(event, carried ?? null, {
    ...TEST_STAGE_LIMITS,
    turn: { ...TEST_TURN_LIMITS, historyLimit: TEST_TURN_HISTORY_LIMIT },
  });
}
