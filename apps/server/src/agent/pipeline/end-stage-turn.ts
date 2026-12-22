/**
 * Complete's arm on the run of a pipeline turn (design/stage-workflow.md →
 * Run ownership): `turn` naming the turn → `ended` on a reply, or the run
 * `failed` on a degraded or truncated one, in Complete's transaction after
 * the turn's own writes, so the run and its turn end together.
 */

import { match, P } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { TurnDegradeReasonValue } from "../store/schema.js";
import type { StageRunStore } from "./store/stage-runs.js";

/**
 * `failed`: the turn's ending failed the run. `run_moved`: the run does not
 * name the turn as its stage's.
 */
export type StageTurnEnded = { kind: "ended" } | { kind: "failed" } | { kind: "run_moved" };

/** An ending that is no stage's reply: the run's failure. */
export type StageTurnFailure =
  | { reason: "turn_degraded"; detail: TurnDegradeReasonValue }
  | { reason: "turn_truncated"; detail: null };

interface TurnRef {
  turnId: string;
  conversationId: string;
}

export async function endStageTurn(
  tx: Transaction,
  deps: {
    stageRuns: Pick<
      StageRunStore,
      "findRunNamingTurn" | "lockStageRun" | "endStageTurn" | "failStageRun"
    >;
  },
  turn: TurnRef,
  /** The run's failure, null for a reply. Read only for a run the turn ends. */
  readFailure: () => Promise<StageTurnFailure | null>,
): Promise<StageTurnEnded> {
  const found = await deps.stageRuns.findRunNamingTurn(tx, turn);
  if (found?.status !== "running" || found.phase !== "turn") return { kind: "run_moved" };
  // The lock reads the snapshot's row, or raises 40001 for the transactor to retry.
  const run = await deps.stageRuns.lockStageRun(tx, found.runId);
  if (run === undefined) throw new Error(`run ${found.runId}: gone while its turn is held`);
  const failure = await readFailure();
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
export async function readStageTurnEnded(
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
