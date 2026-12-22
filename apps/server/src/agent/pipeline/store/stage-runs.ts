/**
 * An agentic stage's transitions of its run (design/stage-workflow.md →
 * States). A transition locks the run's row, its use case checks the guard on
 * the {@link StageRunState} it gets, and the write takes the
 * {@link LockedStageRun}, so nothing writes a row it hasn't locked and read in
 * the same transaction. Under REPEATABLE READ that is the conditional UPDATE:
 * a run another transaction moved since the snapshot raises `40001` at the lock.
 *
 * The guards read the checkpoint's `owner` and `turnId` as text and never
 * decode it, so a read is total over every row the CHECK admits.
 */

import { and, eq, type SQL, sql } from "drizzle-orm";
import { single } from "../../../db/helpers.js";
import type { Transaction } from "../../../db/index.js";
import type { PipelineRunFailure } from "../run-failure.js";
import type { StageArtifact, StageCheckpoint, StageTurnEnding } from "../run-types.js";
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
  /** The checkpoint's `owner` and `turnId`; null in the phases that have none. */
  owner: string | null;
  turnId: string | null;
  failureReason: PipelineRunFailureReason | null;
}

/** A run whose row this transaction holds: {@link StageRunStore.lockStageRun}'s, and what every write takes. */
export interface LockedStageRun extends StageRunState {
  readonly locked: true;
}

type StageCheckpointOf<K extends StageCheckpoint["kind"]> = Extract<StageCheckpoint, { kind: K }>;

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

  /** The run's checkpoint, decoded. */
  getStageCheckpoint(tx: Transaction, runId: string): Promise<StageCheckpoint | null>;

  /** `none` → `turn`: `turnId`, which `owner`'s job opened. */
  openStageTurn(
    tx: Transaction,
    run: LockedStageRun,
    turn: { owner: string; turnId: string },
  ): Promise<void>;

  /** `ended` or `extracted`, unchanged but for its owner. */
  setEndingOwner(tx: Transaction, run: LockedStageRun, owner: string): Promise<void>;

  /** `turn` → `ended`. */
  endStageTurn(tx: Transaction, run: LockedStageRun, ending: StageTurnEnding): Promise<void>;

  /** `ended` → `extracted`. */
  storeArtifact(
    tx: Transaction,
    run: LockedStageRun,
    artifact: StageArtifact | null,
  ): Promise<void>;

  /**
   * `extracted` → `none` at `next`, or `completed` with no `next`, keeping the
   * phase. The artifact goes to `stage_outputs` under the stage it is of.
   */
  advanceRun(
    tx: Transaction,
    run: LockedStageRun,
    next: { stageId: string; stageIndex: number; iteration: number } | null,
  ): Promise<void>;

  /** `running` → `failed`, keeping the phase and the checkpoint. */
  failStageRun(tx: Transaction, run: LockedStageRun, failure: PipelineRunFailure): Promise<void>;
}

const STATE_COLUMNS = {
  runId: pipelineRuns.id,
  conversationId: pipelineRuns.conversationId,
  status: pipelineRuns.status,
  stageIndex: pipelineRuns.stageIndex,
  iteration: pipelineRuns.iteration,
  phase: pipelineRuns.stagePhase,
  owner: checkpointText("owner"),
  turnId: checkpointText("turnId"),
  failureReason: pipelineRuns.failureReason,
};

/** A checkpoint field as text: Drizzle has no operator for a JSON field. */
function checkpointText(field: "owner" | "turnId"): SQL<string | null> {
  return sql<string | null>`${pipelineRuns.stageCheckpoint}->>${sql.raw(`'${field}'`)}`;
}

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
          eq(checkpointText("turnId"), turn.turnId),
        ),
      );
    return row;
  }

  async getStageCheckpoint(tx: Transaction, runId: string): Promise<StageCheckpoint | null> {
    const [row] = await tx
      .select({ checkpoint: pipelineRuns.stageCheckpoint })
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, runId));
    return row?.checkpoint ?? null;
  }

  async openStageTurn(
    tx: Transaction,
    run: LockedStageRun,
    turn: { owner: string; turnId: string },
  ): Promise<void> {
    await this.#write(tx, run, {
      stagePhase: "turn",
      stageCheckpoint: {
        kind: "turn",
        stageIndex: run.stageIndex,
        iteration: run.iteration,
        ...turn,
      },
    });
  }

  async setEndingOwner(tx: Transaction, run: LockedStageRun, owner: string): Promise<void> {
    const checkpoint = await this.getStageCheckpoint(tx, run.runId);
    if (checkpoint?.kind !== "ended" && checkpoint?.kind !== "extracted") {
      throw new Error(`run ${run.runId}: no ending to take over in phase ${run.phase}`);
    }
    await this.#write(tx, run, { stageCheckpoint: { ...checkpoint, owner } });
  }

  async endStageTurn(tx: Transaction, run: LockedStageRun, ending: StageTurnEnding): Promise<void> {
    const { kind: _, ...turn } = await this.#checkpoint(tx, run, "turn");
    await this.#write(tx, run, {
      stagePhase: "ended",
      stageCheckpoint: { kind: "ended", ...turn, ending },
    });
  }

  async storeArtifact(
    tx: Transaction,
    run: LockedStageRun,
    artifact: StageArtifact | null,
  ): Promise<void> {
    const { kind: _, ending: __, ...turn } = await this.#checkpoint(tx, run, "ended");
    await this.#write(tx, run, {
      stagePhase: "extracted",
      stageCheckpoint: { kind: "extracted", ...turn, artifact },
    });
  }

  async advanceRun(
    tx: Transaction,
    run: LockedStageRun,
    next: { stageId: string; stageIndex: number; iteration: number } | null,
  ): Promise<void> {
    const { artifact } = await this.#checkpoint(tx, run, "extracted");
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
    await this.#write(tx, run, {
      status: "failed",
      failureReason: failure.reason,
      failureDetail: failure.detail,
    });
  }

  /** The checkpoint of a run locked in phase `kind`, decoded. */
  async #checkpoint<K extends "turn" | "ended" | "extracted">(
    tx: Transaction,
    run: LockedStageRun,
    kind: K,
  ): Promise<StageCheckpointOf<K>> {
    const checkpoint = await this.getStageCheckpoint(tx, run.runId);
    if (!isKind(checkpoint, kind)) {
      throw new Error(`run ${run.runId}: phase ${run.phase}, expected ${kind}`);
    }
    return checkpoint;
  }

  /** The locked run's write: only a `running` run moves, from the phase its guard read. */
  async #write(
    tx: Transaction,
    run: LockedStageRun,
    set: Partial<typeof pipelineRuns.$inferInsert>,
  ): Promise<void> {
    const written = await tx
      .update(pipelineRuns)
      .set(set)
      .where(
        and(
          eq(pipelineRuns.id, run.runId),
          eq(pipelineRuns.status, "running"),
          eq(pipelineRuns.stagePhase, run.phase),
        ),
      )
      .returning({ id: pipelineRuns.id });
    if (written.length !== 1) {
      throw new Error(`run ${run.runId}: ${run.status} in ${run.phase} did not take a stage write`);
    }
  }
}

function isKind<K extends StageCheckpoint["kind"]>(
  checkpoint: StageCheckpoint | null,
  kind: K,
): checkpoint is StageCheckpointOf<K> {
  return checkpoint?.kind === kind;
}
