/**
 * How a stage's run ends outside its turn (design/stage-workflow.md → The
 * workflow), workflow code shared by the stage's workflow and its lane
 * report: `failStageRun`, the Fail of a turn the job still holds, and the
 * run's notice.
 */

import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  CancelledFailure,
  isCancellation,
  log,
  proxyActivities,
} from "@temporalio/workflow";
import { match } from "ts-pattern";
import {
  readActivityFailure,
  rethrowUnlessActivityFailure,
} from "../../temporal/activity-failure.js";
import { TURN_ACTIVITY_OPTIONS } from "../handle-message/activity-options.js";
import {
  type TurnActivities,
  type TurnFailKind,
  turnFailedWriteKey,
} from "../handle-message/turn-activities.js";
import {
  type NotifyStageRunArgs,
  type StageActivities,
  StageActivityErrorSchema,
  type StageRunFailure,
} from "./stage-activities.js";
import { STAGE_ACTIVITY_OPTIONS } from "./stage-activity-options.js";
import type { StageCursor } from "./store/index.js";

const { failStageRun } = proxyActivities<StageActivities>(STAGE_ACTIVITY_OPTIONS.failStageRun);
const { notifyStageRun } = proxyActivities<StageActivities>(STAGE_ACTIVITY_OPTIONS.notifyStageRun);
const { failTurnAndArm } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.failTurnAndArm);

/** The stage job whose run ends: its cursor, its conversation and its workflow id. */
export interface StageJob {
  cursor: StageCursor;
  conversationId: string;
  /** The stage turn's `execution_key`. */
  workflowId: string;
}

/**
 * How a stage's run stands once its job is over. `left`: another job holds
 * the run or is owed it, or it is parked. `stale`: it is elsewhere.
 */
export type StageRunEnd = "failed" | "completed" | "left" | "stale";

/** What the ending is doing, for the caller's query. */
type EndStep = "fail_run" | "notify";

export interface StageEnding {
  failure: StageRunFailure;
  /** The kind a turn the job still holds fails with. */
  ownTurnKind: TurnFailKind;
  onStep: (step: EndStep) => void;
}

/** A state the run's guards exclude: the workflow fails, and the lane reports it. */
export function unreachableStage(what: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(UNREACHABLE_STAGE, UNREACHABLE_STAGE, { what });
}

const UNREACHABLE_STAGE = "unreachable_stage_state";

/** The run's notice, best-effort: out of attempts it is logged and dropped. */
export async function notifyRun(args: NotifyStageRunArgs): Promise<void> {
  try {
    await notifyStageRun(args);
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.warn("stage: run notice out of attempts", { ...args });
  }
}

/**
 * Run a workflow's work so that a cancel requested before it is over ends the
 * workflow cancelled: in place of its result, which would swallow the cancel,
 * and of an activity's failure out of attempts, which is logged by its kind.
 * The non-cancellable {@link endStage} can end either way after the request.
 * Any other error is a bug's, and is rethrown.
 */
export async function cancelWins<T>(job: StageJob, work: () => Promise<T>): Promise<T> {
  const cancelled = () => CancellationScope.current().consideredCancelled;
  try {
    const result = await work();
    if (!cancelled()) return result;
  } catch (error) {
    if (isCancellation(error) || !(error instanceof ActivityFailure) || !cancelled()) throw error;
    const { kind } = readActivityFailure(error, StageActivityErrorSchema);
    log.error("stage: cancelled with its ending out of attempts", {
      ...job.cursor,
      jobId: job.workflowId,
      kind,
    });
  }
  throw new CancelledFailure("stage cancelled");
}

/**
 * Fail the job's run with `failure`, whatever is cancelled meanwhile, and tell
 * its conversation how the run stands. A turn the job still holds is failed by
 * its own Fail, whose arm fails the run.
 */
export async function endStage(job: StageJob, ending: StageEnding): Promise<StageRunEnd> {
  return CancellationScope.nonCancellable(async () => {
    const end = (await failRun(job, ending)) ?? (await failRun(job, ending));
    // The first pass read the turn settled since, so the second can't find it held.
    if (end === null) throw unreachableStage("own_turn_settled");
    return end;
  });
}

/** `failStageRun` and what its verdict owes; null when the job's turn settled in between. */
async function failRun(job: StageJob, ending: StageEnding): Promise<StageRunEnd | null> {
  const { cursor, workflowId } = job;
  ending.onStep("fail_run");
  const verdict = await failStageRun({ ...cursor, workflowId, failure: ending.failure });
  log.info("stage: run ended outside its turn", {
    ...cursor,
    jobId: workflowId,
    reason: ending.failure.reason,
    failure: ending.failure.detail,
    verdict: verdict.kind,
  });
  return match(verdict)
    .returnType<Promise<StageRunEnd | null>>()
    .with({ kind: "failed" }, { kind: "already_failed" }, () => notified(job, ending, "failed"))
    .with({ kind: "already_completed" }, () => notified(job, ending, "completed"))
    .with({ kind: "own_turn" }, () => failOwnTurn(job, ending))
    .with({ kind: "left" }, async () => "left")
    .with({ kind: "stale" }, async () => "stale")
    .exhaustive();
}

async function notified(
  { cursor }: StageJob,
  { onStep }: StageEnding,
  notice: NotifyStageRunArgs["notice"],
): Promise<StageRunEnd> {
  onStep("notify");
  await notifyRun({ runId: cursor.runId, notice });
  return notice;
}

/** The Fail of the turn the job holds with no body running it; null when it had settled. */
async function failOwnTurn(job: StageJob, ending: StageEnding): Promise<StageRunEnd | null> {
  const { conversationId, workflowId } = job;
  const failed = await failTurnAndArm({
    conversationId,
    executionKey: workflowId,
    kind: ending.ownTurnKind,
    writeKey: turnFailedWriteKey(workflowId),
  });
  if (!failed.ok) throw unreachableStage(failed.error.kind);
  return (
    match(failed.value)
      .returnType<Promise<StageRunEnd | null>>()
      .with({ kind: "failed", stageRun: { kind: "failed" } }, () => notified(job, ending, "failed"))
      .with({ kind: "failed", stageRun: { kind: "left" } }, async () => "left")
      .with({ kind: "settled" }, async () => null)
      // The turn was read held by the job's key, and a pipeline turn's Fail arms no cooldown.
      .with(
        { kind: "failed", stageRun: null },
        { kind: "no_turn" },
        { kind: "armed" },
        { kind: "superseded" },
        ({ kind }) => {
          throw unreachableStage(`own_turn_${kind}`);
        },
      )
      .exhaustive()
  );
}
