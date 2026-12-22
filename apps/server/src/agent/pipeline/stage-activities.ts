/**
 * The stage's activities (design/stage-workflow.md → Activities): each one's
 * name, argument and result, for `pipelineStageWorkflow`, its lane report and
 * the reconciler. Arguments and results hold ids, indexes, kinds and statuses
 * only: a pipeline's name, a stage's slug, an artifact and a notice's text
 * stay in Postgres, and each use case loads what it needs by id.
 *
 * Workflow-safe: Zod, pure helpers and types only, so the workflow bundle
 * imports it.
 */

import type { ActivityOutcome } from "../../temporal/activity.js";
import type { FailureReason } from "../../temporal/flow/types.js";
import type { ProviderFailureKind } from "../handle-message/provider-failure.js";
import {
  type ConversationNotFound,
  type PrepareTurnArgs,
  TurnProviderFailureSchema,
} from "../handle-message/turn-activities.js";
import type { TurnDegradeReasonValue } from "../store/schema.js";
import type { StageTurnEnding } from "./run-types.js";
import type { PipelineRunStatus, StageCursor } from "./store/index.js";

/** One execution of the stage's workflow. A later execution may reuse `workflowId`. */
export interface StageJob {
  /** The stage turn's `execution_key`. */
  workflowId: string;
  /** `workflowInfo().firstExecutionRunId`, which a continue-as-new keeps. */
  firstExecutionRunId: string;
}

/** The job's execution token, which the checkpoint's `owner` holds. */
export function stageOwner(job: StageJob): string {
  return `${job.workflowId}@${job.firstExecutionRunId}`;
}

/**
 * The detail of a stage activity's provider failure out of attempts, for
 * `readActivityFailure`: the kinds a turn's preparation throws, and
 * `extractStageArtifact` with it.
 *
 * @public `pipelineStageWorkflow` reads its activities' failures with it.
 */
export const StageActivityErrorSchema = TurnProviderFailureSchema;

/** The run is elsewhere, and nothing was written. `status` is null for a run that does not exist. */
export interface StageStale {
  kind: "stale";
  status: PipelineRunStatus | null;
}

/**
 * Where the run stands for the job about to run its stage. `agentic`: nothing
 * opened, or a turn held. `ending`: the stage's turn completed under `owner`,
 * at the step that is left. `failed`: failed at this cursor.
 */
export type LoadStageRunVerdict =
  | { kind: "agentic"; originTurnId: string | null }
  | { kind: "gate"; originTurnId: string | null }
  | { kind: "ending"; owner: string; ending: StageTurnEnding | { kind: "extracted" } }
  | { kind: "failed" }
  | { kind: "invalid"; reason: "unknown_stage" | "unsupported_stage" }
  | StageStale;

/** `ready`: the origin turn is terminal and owes no delivery. */
export type ReadOriginTurnVerdict = { kind: "ready" } | { kind: "waiting" };

export type ParkStageVerdict = { kind: "parked" } | StageStale;

export interface StageJobArgs extends StageCursor {
  job: StageJob;
}

/**
 * `opened`: the job's own turn, by this call or an earlier attempt of it,
 * with `openedAt`, its `turns.created_at` as ISO, the pause clock's origin.
 * `held`: another turn holds the conversation.
 */
export type OpenStageTurnVerdict =
  | { kind: "opened"; turnId: string; openedAt: string }
  | { kind: "held"; turnId: string }
  | StageStale;

export interface TakeStageEndingArgs extends StageJobArgs {
  /** The owner `loadStageRun` read, which the takeover replaces. */
  from: string;
}

export type TakeStageEndingVerdict = { kind: "taken" } | StageStale;

export type PreparedStageTurn = { kind: "prepared" } | { kind: "turn_failed" };

/** `invalid`: the reply did not give the declared output, and the run failed `artifact_invalid`. */
export type ExtractStageArtifactVerdict = { kind: "extracted" } | { kind: "invalid" } | StageStale;

/** `completed`: the stage was the last. */
export type AdvanceRunVerdict = { kind: "advanced" } | { kind: "completed" } | StageStale;

/** The steps of a stage whose failure out of attempts ends the run. */
type StageStep = "load" | "origin" | "park" | "open" | "take" | "extract" | "advance";

/** What stopped a stage outside its turn: a closed kind, which the run's `failure_detail` holds. */
export type StageErrorDetail =
  | "conversation_held"
  | "cancelled"
  | `${StageStep}_${ProviderFailureKind | "internal"}`
  | `report_${FailureReason}`;

/** Why {@link StageActivities.failStageRun} fails the run. */
export type StageRunFailure =
  | { reason: "stage_error"; detail: StageErrorDetail }
  | { reason: "turn_degraded"; detail: TurnDegradeReasonValue }
  | { reason: "turn_truncated" | "unknown_stage" | "unsupported_stage"; detail: null };

export interface FailStageRunArgs extends StageCursor {
  /** Null for the report of a job that never started, which owns nothing. */
  job: StageJob | null;
  /**
   * The owner `takeStageEnding` was given, once the job started a takeover:
   * one out of attempts may have committed or not, so its ending fails under
   * either owner. Null otherwise.
   */
  replacing: string | null;
  failure: StageRunFailure;
}

/**
 * `already_failed`: the run was failed at this cursor, by this call's earlier
 * attempt or another writer. `already_completed`: the job's own advance ended
 * the run. `own_turn`: the job's turn is held, and its Fail ends the run.
 * `left`: the run stands as another job, or the park, left it.
 */
export type FailStageRunVerdict =
  | { kind: "failed" }
  | { kind: "already_failed" }
  | { kind: "already_completed" }
  | { kind: "own_turn" }
  | { kind: "left"; at: "turn" | "ending" | "parked" }
  | StageStale;

export interface NotifyStageRunArgs {
  runId: string;
  notice: "completed" | "failed";
}

export interface StageActivities {
  loadStageRun(args: StageCursor): Promise<LoadStageRunVerdict>;
  readOriginTurn(args: { turnId: string }): Promise<ReadOriginTurnVerdict>;
  parkStageAtGate(args: StageCursor): Promise<ParkStageVerdict>;
  openStageTurn(
    args: StageJobArgs,
  ): Promise<ActivityOutcome<OpenStageTurnVerdict, ConversationNotFound>>;
  takeStageEnding(args: TakeStageEndingArgs): Promise<TakeStageEndingVerdict>;
  prepareStageTurn(args: PrepareTurnArgs): Promise<ActivityOutcome<PreparedStageTurn, never>>;
  extractStageArtifact(
    args: StageJobArgs,
  ): Promise<ActivityOutcome<ExtractStageArtifactVerdict, never>>;
  advanceRun(args: StageJobArgs): Promise<AdvanceRunVerdict>;
  failStageRun(args: FailStageRunArgs): Promise<FailStageRunVerdict>;
  notifyStageRun(args: NotifyStageRunArgs): Promise<void>;
}
