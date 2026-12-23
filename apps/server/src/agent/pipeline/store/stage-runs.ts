/**
 * An agentic stage's transitions of its run (design/stage-workflow.md →
 * States). A transition locks the run's row, its use case checks the guard on
 * the {@link StageRunState} it gets, and the write takes the
 * {@link LockedStageRun}, so nothing writes a row it hasn't locked and read in
 * the same transaction. Under REPEATABLE READ that is the conditional UPDATE:
 * a run another transaction moved since the snapshot raises `40001` at the lock.
 *
 * The guards read the checkpoint's `turnId` as text and never decode it, so a
 * read is total over every row the CHECK admits.
 */

import { and, eq, type SQL, sql } from "drizzle-orm";
import { single } from "../../../db/helpers.js";
import type { Transaction } from "../../../db/index.js";
import type { PipelineRunFailure } from "../run-failure.js";
import type { StageArtifact } from "../run-types.js";
import type { PipelineRunFailureReason, PipelineRunStatus, StagePhase } from "./index.js";
import { pipelineRuns } from "./schema.js";

/** What every stage guard reads of a run. */
export interface StageRunState {
  runId: string;
  conversationId: string;
  status: PipelineRunStatus;
  stageIndex: number;
  iteration: number;
  phase: StagePhase;
  /** The checkpoint's `turnId`; null in the phases that have none. */
  turnId: string | null;
  failureReason: PipelineRunFailureReason | null;
}

/** A run whose row this transaction holds: {@link StageRunStore.lockStageRun}'s, and what every write takes. */
export interface LockedStageRun extends StageRunState {
  readonly locked: true;
}

export interface StageRunStore {
  readStageRun(tx: Transaction, runId: string): Promise<StageRunState | undefined>;

  /** {@link readStageRun}, the row `FOR UPDATE`. */
  lockStageRun(tx: Transaction, runId: string): Promise<LockedStageRun | undefined>;

  /**
   * The run of `conversationId`, which owns it, whose checkpoint names the
   * turn `turnId`, whatever its status. Undefined when none does.
   */
  findRunNamingTurn(
    tx: Transaction,
    turn: { turnId: string; conversationId: string },
  ): Promise<StageRunState | undefined>;

  /** `none` → `turn`, naming the turn opened. */
  openStageTurn(tx: Transaction, run: LockedStageRun, turnId: string): Promise<void>;

  /** `turn` → `ended`, naming the same turn. */
  endStageTurn(tx: Transaction, run: LockedStageRun): Promise<void>;

  /** `turn` → `none` at the same cursor, its turn failed: the stage starts again. */
  restartStage(tx: Transaction, run: LockedStageRun): Promise<void>;

  /**
   * `ended` → `none` at `next`, or `completed` with no `next`, keeping the
   * phase. The artifact, null for a stage that declares no output, goes to
   * `stage_outputs` under the stage it is of.
   */
  advanceRun(
    tx: Transaction,
    run: LockedStageRun,
    artifact: StageArtifact | null,
    next: { stageId: string; stageIndex: number; iteration: number } | null,
  ): Promise<void>;

  /** `running` → `failed`, keeping the phase and the checkpoint. */
  failStageRun(tx: Transaction, run: LockedStageRun, failure: PipelineRunFailure): Promise<void>;
}

/** The checkpoint's `turnId` as text: Drizzle has no operator for a JSON field. */
const CHECKPOINT_TURN_ID: SQL<string | null> = sql<
  string | null
>`${pipelineRuns.stageCheckpoint}->>'turnId'`;

const STATE_COLUMNS = {
  runId: pipelineRuns.id,
  conversationId: pipelineRuns.conversationId,
  status: pipelineRuns.status,
  stageIndex: pipelineRuns.stageIndex,
  iteration: pipelineRuns.iteration,
  phase: pipelineRuns.stagePhase,
  turnId: CHECKPOINT_TURN_ID,
  failureReason: pipelineRuns.failureReason,
};

export class DrizzleStageRunStore implements StageRunStore {
  async readStageRun(tx: Transaction, runId: string): Promise<StageRunState | undefined> {
    const [row] = await tx
      .select(STATE_COLUMNS)
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, runId));
    return row;
  }

  async lockStageRun(tx: Transaction, runId: string): Promise<LockedStageRun | undefined> {
    const [row] = await tx
      .select(STATE_COLUMNS)
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, runId))
      .for("update");
    return row === undefined ? undefined : { ...row, locked: true };
  }

  async findRunNamingTurn(
    tx: Transaction,
    turn: { turnId: string; conversationId: string },
  ): Promise<StageRunState | undefined> {
    const [row] = await tx
      .select(STATE_COLUMNS)
      .from(pipelineRuns)
      .where(
        and(
          eq(pipelineRuns.conversationId, turn.conversationId),
          eq(CHECKPOINT_TURN_ID, turn.turnId),
        ),
      );
    return row;
  }

  async openStageTurn(tx: Transaction, run: LockedStageRun, turnId: string): Promise<void> {
    await this.#write(tx, run, "none", {
      stagePhase: "turn",
      stageCheckpoint: {
        kind: "turn",
        stageIndex: run.stageIndex,
        iteration: run.iteration,
        turnId,
      },
    });
  }

  async endStageTurn(tx: Transaction, run: LockedStageRun): Promise<void> {
    if (run.turnId === null) throw new Error(`run ${run.runId}: phase ${run.phase} names no turn`);
    await this.#write(tx, run, "turn", {
      stagePhase: "ended",
      stageCheckpoint: {
        kind: "ended",
        stageIndex: run.stageIndex,
        iteration: run.iteration,
        turnId: run.turnId,
      },
    });
  }

  async restartStage(tx: Transaction, run: LockedStageRun): Promise<void> {
    await this.#write(tx, run, "turn", { stagePhase: "none", stageCheckpoint: null });
  }

  async advanceRun(
    tx: Transaction,
    run: LockedStageRun,
    artifact: StageArtifact | null,
    next: { stageId: string; stageIndex: number; iteration: number } | null,
  ): Promise<void> {
    const row = single(
      await tx
        .select({
          currentStage: pipelineRuns.currentStage,
          stageOutputs: pipelineRuns.stageOutputs,
        })
        .from(pipelineRuns)
        .where(eq(pipelineRuns.id, run.runId)),
    );
    const stageOutputs =
      artifact === null ? row.stageOutputs : { ...row.stageOutputs, [row.currentStage]: artifact };
    await this.#write(
      tx,
      run,
      "ended",
      next === null
        ? { stageOutputs, status: "completed" }
        : {
            stageOutputs,
            currentStage: next.stageId,
            stageIndex: next.stageIndex,
            iteration: next.iteration,
            stagePhase: "none",
            stageCheckpoint: null,
          },
    );
  }

  async failStageRun(
    tx: Transaction,
    run: LockedStageRun,
    failure: PipelineRunFailure,
  ): Promise<void> {
    await this.#write(tx, run, run.phase, {
      status: "failed",
      failureReason: failure.reason,
      failureDetail: failure.detail,
    });
  }

  /** The locked run's write: only a `running` run moves, out of `from`. */
  async #write(
    tx: Transaction,
    run: LockedStageRun,
    from: StagePhase,
    set: Partial<typeof pipelineRuns.$inferInsert>,
  ): Promise<void> {
    const written = await tx
      .update(pipelineRuns)
      .set(set)
      .where(
        and(
          eq(pipelineRuns.id, run.runId),
          eq(pipelineRuns.status, "running"),
          eq(pipelineRuns.stagePhase, from),
        ),
      )
      .returning({ id: pipelineRuns.id });
    if (written.length !== 1) {
      throw new Error(
        `run ${run.runId}: ${run.status} in ${run.phase} did not take a write from ${from}`,
      );
    }
  }
}
