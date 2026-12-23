/**
 * Fail's arm on the run of a pipeline turn (design/stage-workflow.md → Run
 * ownership): `turn` naming the turn → the run `failed`, in Fail's
 * transaction after the turn's own writes. Fail retries without limit, so
 * both reads take the run's text fields only and answer every row.
 */

import type { Transaction } from "../../db/index.js";
import type { TurnFailureKindValue } from "../store/schema.js";
import type { StageRunState, StageRunStore } from "./store/stage-runs.js";

/** `left`: the run isn't this turn's to fail. */
export type StageRunFailed = { kind: "failed"; runId: string } | { kind: "left" };

interface TurnRef {
  turnId: string;
  conversationId: string;
}

export async function failStageTurn(
  tx: Transaction,
  deps: { stageRuns: Pick<StageRunStore, "findRunNamingTurn" | "lockStageRun" | "failStageRun"> },
  turn: TurnRef,
  kind: TurnFailureKindValue,
): Promise<StageRunFailed> {
  const found = await deps.stageRuns.findRunNamingTurn(tx, turn);
  if (found?.status !== "running" || found.phase !== "turn") return { kind: "left" };
  // The lock reads the snapshot's row, or raises 40001 for the transactor to retry.
  const run = await deps.stageRuns.lockStageRun(tx, found.runId);
  if (run === undefined) return { kind: "left" };
  await deps.stageRuns.failStageRun(tx, run, { reason: "stage_error", detail: kind });
  return { kind: "failed", runId: run.runId };
}

/** What {@link failStageTurn} committed for a failed turn, read back from the run. */
export async function readStageTurnFailed(
  tx: Transaction,
  deps: { stageRuns: Pick<StageRunStore, "findRunNamingTurn"> },
  turn: TurnRef,
): Promise<StageRunFailed> {
  const run = await deps.stageRuns.findRunNamingTurn(tx, turn);
  return run !== undefined && isTurnFailure(run)
    ? { kind: "failed", runId: run.runId }
    : { kind: "left" };
}

function isTurnFailure(run: StageRunState): boolean {
  return run.status === "failed" && run.failureReason === "stage_error" && run.phase === "turn";
}
