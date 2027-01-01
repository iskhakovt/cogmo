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

import { z } from "zod";
import type { ActivityOutcome } from "../../temporal/activity.js";
import type { FailureReason } from "../../temporal/flow/types.js";
import type { ProviderFailureKind } from "../handle-message/provider-failure.js";
import {
  type ConversationNotFound,
  type PrepareTurnArgs,
  TurnProviderFailureSchema,
} from "../handle-message/turn-activities.js";
import type { PipelineRunStatus, StageCursor } from "./store/index.js";

/**
 * What the Complete of a stage's turn did to its run (`stageCompletion`).
 * `failed`: the turn's ending failed the run. `run_moved`: the run does not
 * name the turn as its stage's.
 */
export const StageTurnEndedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ended") }),
  z.object({ kind: z.literal("failed") }),
  z.object({ kind: z.literal("run_moved") }),
]);

export type StageTurnEnded = z.infer<typeof StageTurnEndedSchema>;

/**
 * The detail of a stage activity's provider failure out of attempts, for
 * `readActivityFailure`: the kinds a turn's preparation throws, and
 * `finishStage` with it.
 */
export const StageActivityErrorSchema = TurnProviderFailureSchema;

/** The run is elsewhere, and nothing was written. `status` is null for a run that does not exist. */
export interface StageStale {
  kind: "stale";
  status: PipelineRunStatus | null;
}

/**
 * Where the run stands for the job about to run its stage. `agentic`: nothing
 * opened, or a turn held. `ended`: the stage's turn completed, and
 * `finishStage` is left. `failed`: failed at this cursor.
 */
export type LoadStageRunVerdict =
  | { kind: "agentic"; originTurnId: string | null }
  | { kind: "gate"; originTurnId: string | null }
  | { kind: "ended" }
  | { kind: "failed" }
  | { kind: "invalid"; reason: "unknown_stage" | "unsupported_stage" }
  | StageStale;

/** `ready`: the origin turn is terminal and owes no delivery. */
export type ReadOriginTurnVerdict = { kind: "ready" } | { kind: "waiting" };

export type ParkStageVerdict = { kind: "parked" } | StageStale;

export interface OpenStageTurnArgs extends StageCursor {
  /** The job's, and the stage turn's `execution_key`. */
  workflowId: string;
}

/**
 * `opened`: the turn the job's workflow id owns, by this call or an earlier
 * one, with `openedAt`, its `turns.created_at` as ISO, the pause clock's origin.
 * `held`: another turn holds the conversation. `spent`: the job's own turn
 * ended and the run doesn't name it, so the job has nothing left to open.
 */
export type OpenStageTurnVerdict =
  | { kind: "opened"; turnId: string; openedAt: string }
  | { kind: "held"; turnId: string }
  | { kind: "spent" }
  | StageStale;

export type PreparedStageTurn = { kind: "prepared" } | { kind: "turn_failed" };

/**
 * `completed`: the stage was the last. `invalid`: the reply did not give the
 * declared output, and the run failed `artifact_invalid`.
 */
export type FinishStageVerdict =
  { kind: "advanced" } | { kind: "completed" } | { kind: "invalid" } | StageStale;

/** The steps of a stage whose failure out of attempts ends the run. */
type StageStep = "load" | "origin" | "park" | "open" | "finish";

/** What stopped a stage outside its turn: a closed kind, which the run's `failure_detail` holds. */
export type StageErrorDetail =
  | "conversation_held"
  | "cancelled"
  | `${StageStep}_${ProviderFailureKind | "internal"}`
  | `report_${FailureReason}`;

/**
 * Why {@link StageActivities.failStageRun} fails the run. A degraded or
 * truncated turn fails it in its own Complete.
 */
export type StageRunFailure =
  | { reason: "stage_error"; detail: StageErrorDetail }
  | { reason: "unknown_stage" | "unsupported_stage"; detail: null };

export interface FailStageRunArgs extends StageCursor {
  /** The job's, which tells its own held turn from another's. */
  workflowId: string;
  failure: StageRunFailure;
}

/**
 * `already_failed`: the run was failed at this cursor, by this call's earlier
 * attempt or another writer. `already_completed`: the last stage finished.
 * `own_turn`: the job's turn is held, and its Fail ends the run. `left`:
 * another job's turn is held, the run is parked, or the job is spent and the
 * run another job's.
 */
export type FailStageRunVerdict =
  | { kind: "failed" }
  | { kind: "already_failed" }
  | { kind: "already_completed" }
  | { kind: "own_turn" }
  | { kind: "left"; at: "turn" | "parked" | "spent" }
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
    args: OpenStageTurnArgs,
  ): Promise<ActivityOutcome<OpenStageTurnVerdict, ConversationNotFound>>;
  prepareStageTurn(args: PrepareTurnArgs): Promise<ActivityOutcome<PreparedStageTurn, never>>;
  finishStage(args: StageCursor): Promise<ActivityOutcome<FinishStageVerdict, never>>;
  failStageRun(args: FailStageRunArgs): Promise<FailStageRunVerdict>;
  notifyStageRun(args: NotifyStageRunArgs): Promise<void>;
}
