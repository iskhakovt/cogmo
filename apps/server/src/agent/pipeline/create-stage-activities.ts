/**
 * The stage's activities (design/stage-workflow.md → Activities): each one use
 * case with its deps bound at boot, registered through `resultActivity` where
 * the use case returns a `Result`. `prepareStageTurn` and
 * `extractStageArtifact` heartbeat, and the extraction gets its attempt's
 * cancellation.
 */

import { resultActivity } from "../../temporal/activity.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import { TURN_HEARTBEAT_INTERVAL } from "../handle-message/create-turn-activities.js";
import type { PrepareTurnArgs } from "../handle-message/turn-activities.js";
import { type AdvanceRunDeps, advanceRun } from "./advance-run.js";
import { type ExtractStageArtifactDeps, extractStageArtifact } from "./extract-stage-artifact.js";
import { type FailStageRunDeps, failStageRun } from "./fail-stage-run.js";
import { type LoadStageRunDeps, loadStageRun } from "./load-stage-run.js";
import { type NotifyStageRunDeps, notifyStageRun } from "./notify-stage-run.js";
import { type OpenStageTurnDeps, openStageTurn } from "./open-stage-turn.js";
import { type ParkStageAtGateDeps, parkStageAtGate } from "./park-stage-at-gate.js";
import { type PrepareStageTurnDeps, prepareStageTurn } from "./prepare-stage-turn.js";
import { type ReadOriginTurnDeps, readOriginTurn } from "./read-origin-turn.js";
import type { StageActivities, StageJobArgs } from "./stage-activities.js";
import { type TakeStageEndingDeps, takeStageEnding } from "./take-stage-ending.js";

/** Every stage use case's deps; an intersection, since they pick different methods of the same stores. */
export type StageActivityDeps = LoadStageRunDeps &
  ReadOriginTurnDeps &
  ParkStageAtGateDeps &
  OpenStageTurnDeps &
  TakeStageEndingDeps &
  PrepareStageTurnDeps &
  ExtractStageArtifactDeps &
  AdvanceRunDeps &
  FailStageRunDeps &
  NotifyStageRunDeps;

/** Out of attempts, each kind is the workflow's to pause or fail on. */
const PROVIDER_FAILURES = {
  provider_unavailable: "retryable",
  auth: "non_retryable",
  billing: "non_retryable",
  bad_request: "non_retryable",
} as const;

/**
 * The stage workflow's activities, by the names `StageActivities` fixes.
 *
 * @public `pipelineStageWorkflow`'s registration binds them at boot.
 */
export function createStageActivities(deps: StageActivityDeps): StageActivities {
  return {
    loadStageRun: (args) => loadStageRun(deps, args),
    readOriginTurn: (args) => readOriginTurn(deps, args),
    parkStageAtGate: (args) => parkStageAtGate(deps, args),
    openStageTurn: resultActivity((args: StageJobArgs) => openStageTurn(deps, args), {
      conversation_not_found: "outcome",
    }),
    takeStageEnding: (args) => takeStageEnding(deps, args),
    prepareStageTurn: resultActivity(
      (args: PrepareTurnArgs) =>
        heartbeating(() => prepareStageTurn(deps, args), TURN_HEARTBEAT_INTERVAL),
      PROVIDER_FAILURES,
    ),
    extractStageArtifact: resultActivity(
      (args: StageJobArgs) =>
        heartbeating(
          (signal) => extractStageArtifact(deps, { ...args, signal }),
          TURN_HEARTBEAT_INTERVAL,
        ),
      PROVIDER_FAILURES,
    ),
    advanceRun: (args) => advanceRun(deps, args),
    failStageRun: (args) => failStageRun(deps, args),
    notifyStageRun: (args) => notifyStageRun(deps, args),
  };
}
