/**
 * Complete's arm on the run of a pipeline turn (design/stage-workflow.md →
 * Run ownership): `turn` naming the turn → `ended`, in Complete's transaction
 * after the turn's own writes, so the run and its turn end together.
 */

import { match, P } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { StageTurnEnding } from "./run-types.js";
import type { StageRunStore } from "./store/stage-runs.js";

/** `run_moved`: the run no longer names the turn as its stage's. */
export type StageTurnEnded = { kind: "ended"; ending: StageTurnEnding } | { kind: "run_moved" };

interface TurnRef {
  turnId: string;
  conversationId: string;
}

export async function endStageTurn(
  tx: Transaction,
  deps: { stageRuns: Pick<StageRunStore, "findRunNamingTurn" | "lockStageRun" | "endStageTurn"> },
  turn: TurnRef,
  /** The ending, read only for a run that takes it. */
  readEnding: () => Promise<StageTurnEnding>,
): Promise<StageTurnEnded> {
  const found = await deps.stageRuns.findRunNamingTurn(tx, turn);
  if (found?.status !== "running" || found.phase !== "turn") return { kind: "run_moved" };
  // The lock reads the snapshot's row, or raises 40001 for the transactor to retry.
  const run = await deps.stageRuns.lockStageRun(tx, found.runId);
  if (run === undefined) throw new Error(`run ${found.runId}: gone while its turn is held`);
  const ending = await readEnding();
  await deps.stageRuns.endStageTurn(tx, run, ending);
  return { kind: "ended", ending };
}

/** What {@link endStageTurn} committed for a completed turn, read back from the run. */
export async function readStageTurnEnded(
  tx: Transaction,
  deps: { stageRuns: Pick<StageRunStore, "findRunNamingTurn" | "getStageCheckpoint"> },
  turn: TurnRef,
): Promise<StageTurnEnded> {
  const run = await deps.stageRuns.findRunNamingTurn(tx, turn);
  if (run === undefined) return { kind: "run_moved" };
  return (
    match(await deps.stageRuns.getStageCheckpoint(tx, run.runId))
      .returnType<StageTurnEnded>()
      .with({ kind: "ended" }, ({ ending }) => ({ kind: "ended", ending }))
      // Only a `replied` ending is extracted.
      .with({ kind: "extracted" }, () => ({ kind: "ended", ending: { kind: "replied" } }))
      .with(null, { kind: P.union("gate", "turn") }, () => ({ kind: "run_moved" }))
      .exhaustive()
  );
}
