/**
 * Where a run stands for a stage execution, as the columns of the run
 * ownership table (design/stage-workflow.md → Run ownership): each stage use
 * case matches it exhaustively, so every cell has a verdict.
 */

import { match, P } from "ts-pattern";
import { isAt, type PipelineRunStatus, type StageCursor } from "./store/index.js";
import type { StageRunState } from "./store/stage-runs.js";

export type StageStanding<R extends StageRunState> =
  /** `running` at the cursor, nothing opened. */
  | { at: "none"; run: R }
  /** `running` at the cursor, the stage's turn `turnId` held. */
  | { at: "turn"; run: R; turnId: string }
  /** `running` at the cursor, the stage's turn completed and its artifact owed. */
  | { at: "ended"; run: R; turnId: string }
  /** Parked at the cursor's gate. */
  | { at: "gate"; run: R }
  /** Terminal at the cursor. */
  | { at: "over"; run: R; status: "completed" | "failed" | "cancelled" }
  /** At another cursor, in any status. */
  | { at: "elsewhere"; run: R }
  /** At the cursor in a status no code sets, or no such run. */
  | { at: "unknown"; status: PipelineRunStatus | null };

export function stageStandingOf<R extends StageRunState>(
  run: R | undefined,
  cursor: Pick<StageCursor, "stageIndex" | "iteration">,
): StageStanding<R> {
  if (run === undefined) return { at: "unknown", status: null };
  if (!isAt(run, cursor)) return { at: "elsewhere", run };
  return match(run.status)
    .returnType<StageStanding<R>>()
    .with("running", () => runningStanding(run))
    .with("waiting_gate", () => ({ at: "gate", run }))
    .with("completed", "failed", "cancelled", (status) => ({ at: "over", run, status }))
    .with("queued", "waiting_event", (status) => ({ at: "unknown", status }))
    .exhaustive();
}

function runningStanding<R extends StageRunState>(run: R): StageStanding<R> {
  return match({ phase: run.phase, turnId: run.turnId })
    .returnType<StageStanding<R>>()
    .with({ phase: "none" }, () => ({ at: "none", run }))
    .with({ phase: P.union("turn", "ended"), turnId: P.string }, ({ phase, turnId }) => ({
      at: phase,
      run,
      turnId,
    }))
    .with({ phase: "gate" }, { turnId: null }, ({ phase }) => {
      // chk_pipeline_runs_stage_phase refuses both rows.
      throw new Error(`run ${run.runId}: running in phase ${phase} without its fields`);
    })
    .exhaustive();
}
