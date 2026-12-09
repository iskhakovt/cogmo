import { and, asc, count, desc, eq, getTableColumns, lt, max, sql } from "drizzle-orm";
import { single } from "../../../db/helpers.js";
import type { Transaction } from "../../../db/index.js";
import type { PipelineRunCancellation, PipelineRunFailure } from "../run-failure.js";
import type { GateResolution, StageArtifact, StageOutputs } from "../run-types.js";
import type { PipelineDefinition } from "../types.js";
import {
  pipelineDefinitions,
  type pipelineRunFailureReason,
  type pipelineRunStatus,
  pipelineRuns,
} from "./schema.js";

export interface PipelineDefinitionRow {
  id: string;
  userId: string;
  name: string;
  version: number;
  sourceText: string;
  compiled: PipelineDefinition;
  active: boolean;
  createdAt: Date;
}

export interface PipelineStore {
  /**
   * Insert the next version for `(userId, name)` — version 1 when the name
   * is new, `max(version) + 1` otherwise. Always inserts `active: false`;
   * activation is a separate, explicit step after the user confirms the
   * preview. The `UNIQUE(user_id, name, version)` index backstops the
   * read-compute-insert against a concurrent define for the same name
   * (REPEATABLE READ doesn't predicate-lock); at single-user scale the
   * 23505 from a lost race is acceptable — the tool surfaces it and the
   * user retries.
   */
  insertDefinition(
    tx: Transaction,
    params: {
      userId: string;
      name: string;
      sourceText: string;
      compiled: PipelineDefinition;
    },
  ): Promise<PipelineDefinitionRow>;

  getDefinition(tx: Transaction, id: string): Promise<PipelineDefinitionRow | undefined>;

  /** Look up one version of a named pipeline; latest version when `version` is omitted. */
  getDefinitionByName(
    tx: Transaction,
    userId: string,
    name: string,
    version?: number,
  ): Promise<PipelineDefinitionRow | undefined>;

  /**
   * The active version for `(userId, name)`, or undefined when no version of
   * that name is active. Runs start from this row and pin its id.
   */
  getActiveDefinition(
    tx: Transaction,
    userId: string,
    name: string,
  ): Promise<PipelineDefinitionRow | undefined>;

  /** All definition rows for a user, name ASC then version DESC. */
  listDefinitions(tx: Transaction, userId: string): Promise<readonly PipelineDefinitionRow[]>;

  /**
   * Row count for a user — the cap checks' shape. A dedicated COUNT(*)
   * because every full-row read runs the `compiled` column through
   * jsonbZod's `PipelineDefinitionSchema.parse`; counting via
   * `listDefinitions().length` near the cap would Zod-parse hundreds of
   * definitions to produce one integer.
   */
  countDefinitions(tx: Transaction, userId: string): Promise<number>;

  /**
   * Activate one version: deactivate the current active row for
   * `(userId, name)`, then flip the target on — that order keeps the
   * partial unique index satisfied throughout the tx. Ownership-checked:
   * an id belonging to another user reports `not_found`.
   */
  activateDefinition(
    tx: Transaction,
    userId: string,
    id: string,
  ): Promise<
    | { kind: "activated"; name: string; version: number }
    | { kind: "already_active"; name: string; version: number }
    | { kind: "not_found" }
  >;
}

export class DrizzlePipelineStore implements PipelineStore {
  async insertDefinition(
    tx: Transaction,
    params: {
      userId: string;
      name: string;
      sourceText: string;
      compiled: PipelineDefinition;
    },
  ): Promise<PipelineDefinitionRow> {
    const maxRows = await tx
      .select({ value: max(pipelineDefinitions.version) })
      .from(pipelineDefinitions)
      .where(
        and(
          eq(pipelineDefinitions.userId, params.userId),
          eq(pipelineDefinitions.name, params.name),
        ),
      );
    const version = (maxRows[0]?.value ?? 0) + 1;
    return single(
      await tx
        .insert(pipelineDefinitions)
        .values({
          userId: params.userId,
          name: params.name,
          version,
          sourceText: params.sourceText,
          compiled: params.compiled,
          active: false,
        })
        .returning(),
    );
  }

  async getDefinition(tx: Transaction, id: string): Promise<PipelineDefinitionRow | undefined> {
    const rows = await tx
      .select()
      .from(pipelineDefinitions)
      .where(eq(pipelineDefinitions.id, id))
      .limit(1);
    return rows[0];
  }

  async getDefinitionByName(
    tx: Transaction,
    userId: string,
    name: string,
    version?: number,
  ): Promise<PipelineDefinitionRow | undefined> {
    const conditions = [
      eq(pipelineDefinitions.userId, userId),
      eq(pipelineDefinitions.name, name),
      ...(version !== undefined ? [eq(pipelineDefinitions.version, version)] : []),
    ];
    const rows = await tx
      .select()
      .from(pipelineDefinitions)
      .where(and(...conditions))
      .orderBy(desc(pipelineDefinitions.version))
      .limit(1);
    return rows[0];
  }

  async getActiveDefinition(
    tx: Transaction,
    userId: string,
    name: string,
  ): Promise<PipelineDefinitionRow | undefined> {
    const rows = await tx
      .select()
      .from(pipelineDefinitions)
      .where(
        and(
          eq(pipelineDefinitions.userId, userId),
          eq(pipelineDefinitions.name, name),
          eq(pipelineDefinitions.active, true),
        ),
      )
      .limit(1);
    return rows[0];
  }

  async listDefinitions(
    tx: Transaction,
    userId: string,
  ): Promise<readonly PipelineDefinitionRow[]> {
    return tx
      .select()
      .from(pipelineDefinitions)
      .where(eq(pipelineDefinitions.userId, userId))
      .orderBy(pipelineDefinitions.name, desc(pipelineDefinitions.version));
  }

  async countDefinitions(tx: Transaction, userId: string): Promise<number> {
    const rows = await tx
      .select({ value: count() })
      .from(pipelineDefinitions)
      .where(eq(pipelineDefinitions.userId, userId));
    return rows[0]?.value ?? 0;
  }

  async activateDefinition(
    tx: Transaction,
    userId: string,
    id: string,
  ): Promise<
    | { kind: "activated"; name: string; version: number }
    | { kind: "already_active"; name: string; version: number }
    | { kind: "not_found" }
  > {
    // The lock queues activations but can't refresh the loser's snapshot
    // (`.agents/rules/store-pattern.md`). A loser retries on 40001 only when it
    // writes a row the winner changed — this version (FOR UPDATE) or the one
    // the winner deactivated. With no version active the loser gets 23505 on
    // `uq_pipeline_definitions_active` (todo.md).
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${userId}))`);
    const rows = await tx
      .select()
      .from(pipelineDefinitions)
      .where(and(eq(pipelineDefinitions.id, id), eq(pipelineDefinitions.userId, userId)))
      .limit(1)
      .for("update");
    const row = rows[0];
    if (!row) return { kind: "not_found" as const };
    if (row.active) {
      return { kind: "already_active" as const, name: row.name, version: row.version };
    }

    await tx
      .update(pipelineDefinitions)
      .set({ active: false })
      .where(
        and(
          eq(pipelineDefinitions.userId, userId),
          eq(pipelineDefinitions.name, row.name),
          eq(pipelineDefinitions.active, true),
        ),
      );
    await tx
      .update(pipelineDefinitions)
      .set({ active: true })
      .where(eq(pipelineDefinitions.id, id));
    return { kind: "activated" as const, name: row.name, version: row.version };
  }
}

// --- Runs ---

// Derived from the pgEnum so the enum stays the single source of truth — no
// hand-maintained union to drift from the DB type (architecture-rules: pgEnum
// → TypeScript union).
export type PipelineRunStatus = (typeof pipelineRunStatus.enumValues)[number];
type PipelineRunFailureReason = (typeof pipelineRunFailureReason.enumValues)[number];

const TERMINAL_RUN_STATUSES: ReadonlyArray<PipelineRunStatus> = [
  "completed",
  "failed",
  "cancelled",
] as const;

/** True when a run is in a state it will not transition out of. */
export function isTerminalPipelineRunStatus(status: PipelineRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

export interface PipelineRunRow {
  id: string;
  definitionId: string;
  conversationId: string;
  status: PipelineRunStatus;
  currentStage: string;
  iteration: number;
  stageOutputs: StageOutputs;
  failureReason: PipelineRunFailureReason | null;
  failureDetail: string | null;
  gateResolution: GateResolution | null;
  idempotencyKey: string | null;
  createdAt: Date;
}

/** A run joined to the definition version it pinned at start. */
export interface PipelineRunWithDefinition {
  run: PipelineRunRow;
  definition: PipelineDefinitionRow;
}

/**
 * Where a run was when a conditional mutation found it elsewhere, read under
 * the row lock that decided `stale`. A step re-run after its own commit uses
 * it to tell "already where I would have put it" from "moved elsewhere"
 * without a second read.
 */
interface RunCursor {
  status: PipelineRunStatus;
  currentStage: string;
  iteration: number;
}

type RunTransition =
  | { kind: "transitioned" }
  | ({ kind: "stale" } & RunCursor)
  | { kind: "not_found" };

/** Result of recording a stage output and moving the run forward. */
type RunAdvance = { kind: "advanced" } | ({ kind: "stale" } & RunCursor) | { kind: "not_found" };

/** The stage execution a `pipeline/stage.due` delivery names. */
export interface StageCursor {
  runId: string;
  stageId: string;
  iteration: number;
}

/**
 * Result of failing a run from a stage execution. `already_failed` is the
 * failure this execution committed before its step result was lost: the run
 * is `failed` with the same reason, cursor unmoved.
 */
export type StageFailure =
  | { kind: "failed"; conversationId: string }
  | { kind: "already_failed"; conversationId: string }
  | ({ kind: "stale" } & RunCursor)
  | { kind: "not_found" };

/**
 * Run-state access for the pipeline run engine. Separate interface from
 * {@link PipelineStore} (definitions) so the stage runner mocks a tight
 * surface — definitions and runs have different consumers (compiler/tools
 * vs. the orchestrator).
 */
export interface PipelineRunStore {
  /** Open a new run at `running`, iteration 0, no outputs, on `currentStage`. */
  createRun(
    tx: Transaction,
    params: { definitionId: string; conversationId: string; currentStage: string },
  ): Promise<PipelineRunRow>;

  /**
   * {@link createRun} keyed on the durable tool call that requested it. A
   * retry of that call — a step replay, or the re-execution after a crash
   * between commit and Inngest recording the step — returns the existing row
   * as `recovered` instead of opening a second run. Keyed insert
   * (`.agents/rules/inngest.md`).
   */
  insertOrRecoverRun(
    tx: Transaction,
    params: {
      definitionId: string;
      conversationId: string;
      currentStage: string;
      idempotencyKey: string;
    },
  ): Promise<{ kind: "new" | "recovered"; row: PipelineRunRow }>;

  getRun(tx: Transaction, id: string): Promise<PipelineRunRow | undefined>;

  /**
   * Read-only counterpart to {@link insertOrRecoverRun}'s conflict arm — lets
   * the starter recognise a retry before it creates the run's conversation.
   */
  getRunByIdempotencyKey(tx: Transaction, key: string): Promise<PipelineRunRow | undefined>;

  /** The run plus its pinned definition, or undefined when the run doesn't exist. */
  getRunWithDefinition(tx: Transaction, id: string): Promise<PipelineRunWithDefinition | undefined>;

  /**
   * Every run parked at `waiting_gate` created before `createdBefore`, joined
   * to its pinned definition, oldest first: the cutover's re-arm
   * (design/orchestration-temporal.md → Cutover).
   */
  listRunsParkedAtGate(
    tx: Transaction,
    args: { createdBefore: Date },
  ): Promise<PipelineRunWithDefinition[]>;

  /**
   * Park the run on the gate stage it sits on: `running` → `waiting_gate`.
   * Conditional on `running`, so a duplicate delivery is a no-op `stale`.
   */
  parkAtGate(tx: Transaction, id: string): Promise<RunTransition>;

  /**
   * Claim the gate a run is parked on for one resolution: flip
   * `waiting_gate → running` and record `claim` as the run's gate resolution,
   * under the same row lock. A run that isn't parked is `stale` and keeps
   * whatever claim it already carries.
   */
  claimGate(tx: Transaction, id: string, claim: GateResolution): Promise<RunTransition>;

  /**
   * Record `output` for `fromStage` (when the stage declares one) and move
   * `current_stage` to `toStage`, status back to `running`. Conditional on
   * the row sitting at `fromStage` — a retried persist that already advanced
   * returns `stale`.
   */
  advanceStage(
    tx: Transaction,
    params: {
      runId: string;
      fromStage: string;
      output: StageArtifact | null;
      toStage: string;
    },
  ): Promise<RunAdvance>;

  /** Record the final stage's `output` and mark the run `completed`. */
  completeRun(
    tx: Transaction,
    params: { runId: string; fromStage: string; output: StageArtifact | null },
  ): Promise<RunAdvance>;

  /**
   * Terminal failure from any non-terminal state, for a caller that has
   * already checked where the run is in the same transaction.
   */
  failRun(
    tx: Transaction,
    id: string,
    failure: PipelineRunFailure,
  ): Promise<
    | { kind: "failed"; conversationId: string }
    | { kind: "already_terminal"; status: PipelineRunStatus }
    | { kind: "not_found" }
  >;

  /**
   * {@link failRun} from a stage execution: fails the run only while its
   * cursor still points at `cursor`'s stage and iteration, so a delivery the
   * run has moved past cannot fail it. A run already `failed` there with the
   * same reason is this execution's own earlier commit (`already_failed`).
   */
  failRunAt(
    tx: Transaction,
    cursor: StageCursor,
    failure: PipelineRunFailure,
  ): Promise<StageFailure>;

  /** Cancel if not already terminal (user/abort path). */
  cancelRunIfActive(
    tx: Transaction,
    id: string,
    cancellation: PipelineRunCancellation,
  ): Promise<
    | { kind: "cancelled"; conversationId: string }
    | { kind: "already_terminal"; status: PipelineRunStatus }
    | { kind: "not_found" }
  >;
}

export class DrizzlePipelineRunStore implements PipelineRunStore {
  async createRun(
    tx: Transaction,
    params: { definitionId: string; conversationId: string; currentStage: string },
  ): Promise<PipelineRunRow> {
    return single(
      await tx
        .insert(pipelineRuns)
        .values({
          definitionId: params.definitionId,
          conversationId: params.conversationId,
          status: "running",
          currentStage: params.currentStage,
          iteration: 0,
          stageOutputs: {},
        })
        .returning(),
    );
  }

  async insertOrRecoverRun(
    tx: Transaction,
    params: {
      definitionId: string;
      conversationId: string;
      currentStage: string;
      idempotencyKey: string;
    },
  ): Promise<{ kind: "new" | "recovered"; row: PipelineRunRow }> {
    // Keyed insert: see `.agents/rules/inngest.md`.
    const rows = await tx
      .insert(pipelineRuns)
      .values({
        definitionId: params.definitionId,
        conversationId: params.conversationId,
        status: "running",
        currentStage: params.currentStage,
        iteration: 0,
        stageOutputs: {},
        idempotencyKey: params.idempotencyKey,
      })
      .onConflictDoUpdate({
        target: pipelineRuns.idempotencyKey,
        set: { idempotencyKey: params.idempotencyKey },
      })
      .returning({ ...getTableColumns(pipelineRuns), inserted: sql<boolean>`(xmax = 0)` });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "new" : "recovered", row };
  }

  async getRun(tx: Transaction, id: string): Promise<PipelineRunRow | undefined> {
    const rows = await tx.select().from(pipelineRuns).where(eq(pipelineRuns.id, id)).limit(1);
    return rows[0];
  }

  async getRunByIdempotencyKey(tx: Transaction, key: string): Promise<PipelineRunRow | undefined> {
    const rows = await tx
      .select()
      .from(pipelineRuns)
      .where(eq(pipelineRuns.idempotencyKey, key))
      .limit(1);
    return rows[0];
  }

  async getRunWithDefinition(
    tx: Transaction,
    id: string,
  ): Promise<PipelineRunWithDefinition | undefined> {
    const rows = await tx
      .select({ run: pipelineRuns, definition: pipelineDefinitions })
      .from(pipelineRuns)
      .innerJoin(pipelineDefinitions, eq(pipelineRuns.definitionId, pipelineDefinitions.id))
      .where(eq(pipelineRuns.id, id))
      .limit(1);
    return rows[0];
  }

  async listRunsParkedAtGate(
    tx: Transaction,
    args: { createdBefore: Date },
  ): Promise<PipelineRunWithDefinition[]> {
    return tx
      .select({ run: pipelineRuns, definition: pipelineDefinitions })
      .from(pipelineRuns)
      .innerJoin(pipelineDefinitions, eq(pipelineRuns.definitionId, pipelineDefinitions.id))
      .where(
        and(
          eq(pipelineRuns.status, "waiting_gate"),
          lt(pipelineRuns.createdAt, args.createdBefore),
        ),
      )
      .orderBy(asc(pipelineRuns.createdAt), asc(pipelineRuns.id));
  }

  async parkAtGate(tx: Transaction, id: string): Promise<RunTransition> {
    return this.#transition(tx, id, "running", { status: "waiting_gate" });
  }

  async claimGate(tx: Transaction, id: string, claim: GateResolution): Promise<RunTransition> {
    return this.#transition(tx, id, "waiting_gate", { status: "running", gateResolution: claim });
  }

  async #transition(
    tx: Transaction,
    id: string,
    from: "running" | "waiting_gate",
    set: { status: PipelineRunStatus; gateResolution?: GateResolution },
  ): Promise<RunTransition> {
    // `.for("update")` row-locks, so two flips of one run serialize: the
    // second raises `40001` once the first commits, and reads the first's
    // status when the transactor retries it.
    const rows = await tx
      .select({
        status: pipelineRuns.status,
        currentStage: pipelineRuns.currentStage,
        iteration: pipelineRuns.iteration,
      })
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, id))
      .limit(1)
      .for("update");
    const row = rows[0];
    if (!row) return { kind: "not_found" as const };
    if (row.status !== from) {
      return {
        kind: "stale" as const,
        status: row.status,
        currentStage: row.currentStage,
        iteration: row.iteration,
      };
    }
    await tx.update(pipelineRuns).set(set).where(eq(pipelineRuns.id, id));
    return { kind: "transitioned" as const };
  }

  async advanceStage(
    tx: Transaction,
    params: {
      runId: string;
      fromStage: string;
      output: StageArtifact | null;
      toStage: string;
    },
  ): Promise<RunAdvance> {
    return this.#recordAndMove(tx, params.runId, params.fromStage, params.output, {
      currentStage: params.toStage,
      status: "running",
    });
  }

  async completeRun(
    tx: Transaction,
    params: { runId: string; fromStage: string; output: StageArtifact | null },
  ): Promise<RunAdvance> {
    // `current_stage` stays on the final stage — the run is terminal, so the
    // cursor's only remaining job is to point at what produced the result.
    return this.#recordAndMove(tx, params.runId, params.fromStage, params.output, {
      currentStage: params.fromStage,
      status: "completed",
    });
  }

  /**
   * Shared read-merge-write for `advanceStage` / `completeRun`. `.for("update")`
   * row-locks so a duplicate delivery for the same run serializes; the
   * `running` and `current_stage === fromStage` guards make a retried persist
   * idempotent. `running` matters twice over: the terminal paths leave
   * `current_stage` untouched, so a stage.due replay after a cancel/fail
   * would otherwise match `fromStage` and resurrect the run, and a run parked
   * at `waiting_gate` on `fromStage` leaves only through a gate claim.
   */
  async #recordAndMove(
    tx: Transaction,
    runId: string,
    fromStage: string,
    output: StageArtifact | null,
    move: { currentStage: string; status: PipelineRunStatus },
  ): Promise<RunAdvance> {
    const rows = await tx
      .select({
        status: pipelineRuns.status,
        currentStage: pipelineRuns.currentStage,
        iteration: pipelineRuns.iteration,
        stageOutputs: pipelineRuns.stageOutputs,
      })
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, runId))
      .limit(1)
      .for("update");
    const row = rows[0];
    if (!row) return { kind: "not_found" as const };
    // TODO(slice 3): once back-edges land, the cursor is (stage, iteration) —
    // this guard must also match `iteration`, or a replayed stage.due for
    // (stageA, iter 0) could re-fire against a run that legitimately looped
    // back to (stageA, iter 1). Sufficient now: iteration is invariantly 0.
    if (row.status !== "running" || row.currentStage !== fromStage) {
      return {
        kind: "stale" as const,
        status: row.status,
        currentStage: row.currentStage,
        iteration: row.iteration,
      };
    }
    const stageOutputs =
      output === null ? row.stageOutputs : { ...row.stageOutputs, [fromStage]: output };
    await tx
      .update(pipelineRuns)
      .set({ stageOutputs, currentStage: move.currentStage, status: move.status })
      .where(eq(pipelineRuns.id, runId));
    return { kind: "advanced" as const };
  }

  async failRun(
    tx: Transaction,
    id: string,
    failure: PipelineRunFailure,
  ): Promise<
    | { kind: "failed"; conversationId: string }
    | { kind: "already_terminal"; status: PipelineRunStatus }
    | { kind: "not_found" }
  > {
    return this.#terminate(tx, id, "failed", failure);
  }

  async failRunAt(
    tx: Transaction,
    cursor: StageCursor,
    failure: PipelineRunFailure,
  ): Promise<StageFailure> {
    const row = await this.#lockForEnd(tx, cursor.runId);
    if (!row) return { kind: "not_found" as const };
    const atCursor = row.currentStage === cursor.stageId && row.iteration === cursor.iteration;
    if (atCursor && row.status === "failed" && row.failureReason === failure.reason) {
      return { kind: "already_failed" as const, conversationId: row.conversationId };
    }
    if (!atCursor || isTerminalPipelineRunStatus(row.status)) {
      return {
        kind: "stale" as const,
        status: row.status,
        currentStage: row.currentStage,
        iteration: row.iteration,
      };
    }
    await this.#end(tx, cursor.runId, "failed", failure);
    return { kind: "failed" as const, conversationId: row.conversationId };
  }

  async cancelRunIfActive(
    tx: Transaction,
    id: string,
    cancellation: PipelineRunCancellation,
  ): Promise<
    | { kind: "cancelled"; conversationId: string }
    | { kind: "already_terminal"; status: PipelineRunStatus }
    | { kind: "not_found" }
  > {
    const result = await this.#terminate(tx, id, "cancelled", cancellation);
    if (result.kind === "failed") {
      return { kind: "cancelled" as const, conversationId: result.conversationId };
    }
    return result;
  }

  /**
   * Move a non-terminal run to a terminal status with why it ended. The race
   * between two concurrent terminations (cancel vs. abort) resolves through
   * the store's isolation contract: `.for("update")` blocks the second tx on
   * the row lock, then REPEATABLE READ raises a 40001 on it when the first
   * commits, and the transactor's retry (up to twice) re-reads the now-terminal
   * row and returns `already_terminal`. Returns `kind: "failed"` on success
   * regardless of target status — the public methods relabel.
   */
  async #terminate(
    tx: Transaction,
    id: string,
    status: "failed" | "cancelled",
    end: PipelineRunFailure | PipelineRunCancellation,
  ): Promise<
    | { kind: "failed"; conversationId: string }
    | { kind: "already_terminal"; status: PipelineRunStatus }
    | { kind: "not_found" }
  > {
    const row = await this.#lockForEnd(tx, id);
    if (!row) return { kind: "not_found" as const };
    if (isTerminalPipelineRunStatus(row.status)) {
      return { kind: "already_terminal" as const, status: row.status };
    }
    await this.#end(tx, id, status, end);
    return { kind: "failed" as const, conversationId: row.conversationId };
  }

  /** Row-lock a run for a terminal flip and read what the guards check. */
  async #lockForEnd(tx: Transaction, id: string) {
    const rows = await tx
      .select({
        status: pipelineRuns.status,
        currentStage: pipelineRuns.currentStage,
        iteration: pipelineRuns.iteration,
        failureReason: pipelineRuns.failureReason,
        conversationId: pipelineRuns.conversationId,
      })
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, id))
      .limit(1)
      .for("update");
    return rows[0];
  }

  /** The terminal write: the status and why the run ended. */
  async #end(
    tx: Transaction,
    id: string,
    status: "failed" | "cancelled",
    end: PipelineRunFailure | PipelineRunCancellation,
  ): Promise<void> {
    await tx
      .update(pipelineRuns)
      .set({ status, failureReason: end.reason, failureDetail: end.detail })
      .where(eq(pipelineRuns.id, id));
  }
}
