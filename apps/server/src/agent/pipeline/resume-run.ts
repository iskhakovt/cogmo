/**
 * `cogmo pipeline resume`: re-drive a stranded run
 * (design/stage-workflow.md → `cogmo pipeline resume <run-id>`).
 *
 * - A run parked on a gate moves to the gate's next waiter, which runs its
 *   full timeout and reminders. The gate and its waiter are read once, before
 *   the transaction that moves them, so a run that has moved since is reported
 *   and left alone.
 * - A run `running` between turns is owed its cursor's `pipeline/stage.due`
 *   under the request's id, whose job opens the stage or finishes an ended one.
 * - A run whose stage's turn is held is left to that turn's own controls.
 */

import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { buildPipelineStageResumeEvent } from "../../temporal/events.js";
import { oweFreshEvent } from "./owe-event.js";
import { type StartNextGateWaiterDeps, startNextGateWaiter } from "./start-next-gate-waiter.js";
import {
  type GateWaiterCursor,
  type NextGateWaiter,
  type PipelineRunRow,
  type PipelineRunStatus,
  type PipelineRunStore,
  parkedGateWaiter,
} from "./store/index.js";

export interface ResumePipelineRunDeps extends StartNextGateWaiterDeps {
  runStore: StartNextGateWaiterDeps["runStore"] & Pick<PipelineRunStore, "getRun">;
}

/**
 * What the resume did. `stage_due`: the stage at `stageIndex` is owed a job.
 * `turn_held`: the stage's turn holds the run's conversation. `not_resumable`:
 * the run is over. The rest are {@link startNextGateWaiter}'s.
 */
export type ResumedPipelineRun =
  | NextGateWaiter
  | { kind: "stage_due"; stageIndex: number }
  | { kind: "turn_held"; conversationId: string }
  | { kind: "not_resumable"; status: PipelineRunStatus };

type Read =
  { kind: "parked"; gate: GateWaiterCursor } | { kind: "done"; resumed: ResumedPipelineRun };

function done(resumed: ResumedPipelineRun): Read {
  return { kind: "done", resumed };
}

export async function resumePipelineRun(
  deps: ResumePipelineRunDeps,
  /** `resumeId` is minted once per request. */
  args: { runId: string; resumeId: string },
): Promise<ResumedPipelineRun> {
  const read = await deps.runInTx(async (tx): Promise<Read> => {
    const run = await deps.runStore.getRun(tx, args.runId);
    if (run === undefined) return done({ kind: "not_found" });
    return match(run)
      .returnType<Promise<Read>>()
      .with({ status: "waiting_gate" }, async ({ id, stageIndex, iteration }) => {
        const waiter = parkedGateWaiter(run);
        // `chk_pipeline_runs_stage_phase`: a parked run is in phase `gate`.
        if (waiter === null) throw new Error(`run ${id} is parked with no waiter`);
        return { kind: "parked", gate: { runId: id, stageIndex, iteration, waiter } };
      })
      .with({ status: "running" }, async () => done(await redrive(deps, tx, run, args.resumeId)))
      .with(
        { status: "queued" },
        { status: "waiting_event" },
        { status: "completed" },
        { status: "failed" },
        { status: "cancelled" },
        async ({ status }) => done({ kind: "not_resumable", status }),
      )
      .exhaustive();
  });
  return match(read)
    .returnType<Promise<ResumedPipelineRun>>()
    .with({ kind: "done" }, async ({ resumed }) => resumed)
    .with({ kind: "parked" }, ({ gate }) => startNextGateWaiter(deps, gate))
    .exhaustive();
}

/** A running run's resume: its stage owed again, unless the stage's turn is held. */
async function redrive(
  { owedEvents }: ResumePipelineRunDeps,
  tx: Transaction,
  run: PipelineRunRow,
  resumeId: string,
): Promise<ResumedPipelineRun> {
  const { id: runId, conversationId, stageIndex, iteration } = run;
  return match(run.stagePhase)
    .returnType<Promise<ResumedPipelineRun>>()
    .with("turn", async () => ({ kind: "turn_held", conversationId }))
    .with("none", "ended", async () => {
      await oweFreshEvent(
        owedEvents,
        tx,
        buildPipelineStageResumeEvent({ runId, stageIndex, iteration, conversationId, resumeId }),
      );
      return { kind: "stage_due", stageIndex };
    })
    .with("gate", () => {
      throw new Error(`run ${runId} is running in phase gate`);
    })
    .exhaustive();
}
