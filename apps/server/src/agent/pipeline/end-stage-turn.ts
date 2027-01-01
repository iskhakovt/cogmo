/**
 * The pipeline's {@link TurnCompletionHook}, Complete's arm on the run of a
 * pipeline turn (design/stage-workflow.md → Run ownership): `turn` naming the
 * turn → `ended` on a reply, or the run `failed` on a degraded or truncated
 * one, in Complete's transaction after the turn's own writes, so the run and
 * its turn end together.
 */

import { match, P } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { TurnEnding } from "../handle-message/replay-turn-ending.js";
import type { TurnDegradeReasonValue } from "../store/schema.js";
import type { TurnCompletionHook } from "../turn/complete-turn.js";
import type { StageTurnEnded } from "./stage-activities.js";
import type { StageRunStore } from "./store/stage-runs.js";

/** An ending that is no stage's reply: the run's failure. */
type StageTurnFailure =
  | { reason: "turn_degraded"; detail: TurnDegradeReasonValue }
  | { reason: "turn_truncated"; detail: null };

interface TurnRef {
  turnId: string;
  conversationId: string;
}

interface StageCompletionDeps {
  stageRuns: Pick<
    StageRunStore,
    "findRunNamingTurn" | "lockStageRun" | "endStageTurn" | "failStageRun"
  >;
}

/** Null for a chat turn, which has no run. */
export function stageCompletion(deps: StageCompletionDeps): TurnCompletionHook {
  return async (tx, turn) =>
    match(turn)
      .returnType<Promise<StageTurnEnded | null>>()
      .with({ batchSource: P.union("user", "scheduled") }, async () => null)
      .with({ batchSource: "pipeline", commit: { kind: "now" } }, ({ commit }) =>
        endStageTurn(tx, deps, turn, commit.ending),
      )
      .with({ batchSource: "pipeline", commit: { kind: "earlier" } }, () =>
        readStageTurnEnded(tx, deps, turn),
      )
      .exhaustive();
}

async function endStageTurn(
  tx: Transaction,
  deps: StageCompletionDeps,
  turn: TurnRef,
  /** Read only for a run the turn ends. */
  readEnding: () => Promise<TurnEnding>,
): Promise<StageTurnEnded> {
  const found = await deps.stageRuns.findRunNamingTurn(tx, turn);
  if (found?.status !== "running" || found.phase !== "turn") return { kind: "run_moved" };
  // The lock reads the snapshot's row, or raises 40001 for the transactor to retry.
  const run = await deps.stageRuns.lockStageRun(tx, found.runId);
  if (run === undefined) throw new Error(`run ${found.runId}: gone while its turn is held`);
  const failure = stageFailure(await readEnding());
  if (failure !== null) {
    await deps.stageRuns.failStageRun(tx, run, failure);
    return { kind: "failed" };
  }
  await deps.stageRuns.endStageTurn(tx, run);
  return { kind: "ended" };
}

/**
 * What {@link endStageTurn} committed for a completed turn, read back from the
 * run while it stands at the turn's stage.
 */
async function readStageTurnEnded(
  tx: Transaction,
  deps: { stageRuns: Pick<StageRunStore, "findRunNamingTurn"> },
  turn: TurnRef,
): Promise<StageTurnEnded> {
  return match(await deps.stageRuns.findRunNamingTurn(tx, turn))
    .returnType<StageTurnEnded>()
    .with({ phase: "ended" }, () => ({ kind: "ended" }))
    .with(
      {
        phase: "turn",
        status: "failed",
        failureReason: P.union("turn_degraded", "turn_truncated"),
      },
      () => ({ kind: "failed" }),
    )
    .with(undefined, { phase: P.union("none", "gate", "turn") }, () => ({ kind: "run_moved" }))
    .exhaustive();
}

/** The run's failure for a turn that ended without a whole reply. */
function stageFailure(ending: TurnEnding): StageTurnFailure | null {
  return match(ending)
    .returnType<StageTurnFailure | null>()
    .with({ kind: "final" }, () => null)
    .with({ kind: "truncated" }, () => ({ reason: "turn_truncated", detail: null }))
    .with({ kind: "degraded" }, ({ reason }) => ({ reason: "turn_degraded", detail: reason }))
    .exhaustive();
}
