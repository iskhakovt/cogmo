import { and, asc, count, desc, eq, getTableColumns, inArray, lt, max, sql } from "drizzle-orm";
import { single } from "../../../db/helpers.js";
import type { Transaction } from "../../../db/index.js";
import type { PipelineRunCancellation, PipelineRunFailure } from "../run-failure.js";
import type { GateResolution, StageArtifact, StageCheckpoint, StageOutputs } from "../run-types.js";
import type { PipelineDefinition } from "../types.js";
import {
  pipelineDefinitions,
  type pipelineRunFailureReason,
  type pipelineRunStatus,
  pipelineRuns,
  type stagePhase,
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

  /** Definitions whose user has yet to be told their stages have fewer tools, by user and name. */
  listOwedToolNotices(tx: Transaction): Promise<readonly PipelineDefinitionRow[]>;

  /**
   * Move these notices `owed` → `sent`, ahead of their send, or back once no chat took it.
   * Returns the ids it moved; the others were already there.
   */
  moveToolNotices(
    tx: Transaction,
    ids: ReadonlyArray<string>,
    to: "sent" | "owed",
  ): Promise<ReadonlyArray<string>>;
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

  async listOwedToolNotices(tx: Transaction): Promise<readonly PipelineDefinitionRow[]> {
    return tx
      .select()
      .from(pipelineDefinitions)
      .where(eq(pipelineDefinitions.toolsNotice, "owed"))
      .orderBy(
        pipelineDefinitions.userId,
        pipelineDefinitions.name,
        desc(pipelineDefinitions.version),
      );
  }

  async moveToolNotices(
    tx: Transaction,
    ids: ReadonlyArray<string>,
    to: "sent" | "owed",
  ): Promise<ReadonlyArray<string>> {
    const from = to === "sent" ? "owed" : "sent";
    const moved = await tx
      .update(pipelineDefinitions)
      .set({ toolsNotice: to })
      .where(
        and(inArray(pipelineDefinitions.id, [...ids]), eq(pipelineDefinitions.toolsNotice, from)),
      )
      .returning({ id: pipelineDefinitions.id });
    return moved.map(({ id }) => id);
  }
}

// --- Runs ---

// Derived from the pgEnum so the enum stays the single source of truth — no
// hand-maintained union to drift from the DB type (architecture-rules: pgEnum
// → TypeScript union).
export type PipelineRunStatus = (typeof pipelineRunStatus.enumValues)[number];
export type PipelineRunFailureReason = (typeof pipelineRunFailureReason.enumValues)[number];
export type StagePhase = (typeof stagePhase.enumValues)[number];

const TERMINAL_RUN_STATUSES: ReadonlyArray<PipelineRunStatus> = [
  "completed",
  "failed",
  "cancelled",
] as const;

/** True when a run is in a state it will not transition out of. */
export function isTerminalPipelineRunStatus(status: PipelineRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

/** The current gate waiter's generation of a run parked at `waiting_gate`, or null. */
export function parkedGateWaiter(
  run: Pick<PipelineRunRow, "status" | "stageCheckpoint">,
): number | null {
  return run.status === "waiting_gate" && run.stageCheckpoint?.kind === "gate"
    ? run.stageCheckpoint.waiter
    : null;
}

export interface PipelineRunRow {
  id: string;
  definitionId: string;
  conversationId: string;
  status: PipelineRunStatus;
  currentStage: string;
  /** `currentStage`'s position in the pinned definition. */
  stageIndex: number;
  iteration: number;
  /** The turn whose `start_pipeline` call opened the run; null for one opened outside a turn. */
  originTurnId: string | null;
  /** The stage execution's status at the cursor, and what that phase carries. */
  stagePhase: StagePhase;
  stageCheckpoint: StageCheckpoint | null;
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
  stageIndex: number;
  iteration: number;
}

type RunTransition =
  { kind: "transitioned" } | ({ kind: "stale" } & RunCursor) | { kind: "not_found" };

/** Result of recording a stage output and moving the run forward. */
type RunAdvance = { kind: "advanced" } | ({ kind: "stale" } & RunCursor) | { kind: "not_found" };

/** The stage execution a `pipeline/stage.due` delivery names. */
export interface StageCursor {
  runId: string;
  stageIndex: number;
  iteration: number;
}

/** One waiter of the gate at a stage execution's cursor. */
export interface GateWaiterCursor extends StageCursor {
  waiter: number;
}

/** One stage of a pinned definition: its slug and its position. */
export interface StagePosition {
  id: string;
  index: number;
}

/** What opens a run, on `stage` of its definition. */
export interface OpenRunParams {
  definitionId: string;
  conversationId: string;
  stage: StagePosition;
  originTurnId: string | null;
}

/**
 * Result of moving a parked run to its next gate waiter. `superseded`: the run
 * is parked at the gate the caller named, on another waiter. `gate_moved`: it
 * is parked at another gate.
 */
export type NextGateWaiter =
  | { kind: "moved"; waiter: number }
  | { kind: "superseded"; waiter: number }
  | { kind: "gate_moved"; stageIndex: number; iteration: number }
  | { kind: "not_parked"; status: PipelineRunStatus }
  | { kind: "not_found" };

/**
 * Run-state access for the pipeline run engine. Separate interface from
 * {@link PipelineStore} (definitions) so the stage's use cases mock a tight
 * surface — definitions and runs have different consumers (compiler/tools
 * vs. the orchestrator).
 */
export interface PipelineRunStore {
  /** Open a new run at `running`, iteration 0, phase `none`, no outputs, on `stage`. */
  createRun(tx: Transaction, params: OpenRunParams): Promise<PipelineRunRow>;

  /**
   * {@link createRun} keyed on the durable tool call that requested it. A
   * retry of that call, whose result was lost after the commit, returns the
   * existing row as `recovered` instead of opening a second run. Keyed insert
   * (`.agents/rules/store-pattern.md` → Keyed inserts).
   */
  insertOrRecoverRun(
    tx: Transaction,
    params: OpenRunParams & { idempotencyKey: string },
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

  /** The runs of a conversation parked at `waiting_gate`, with their pinned definitions, oldest first. */
  listRunsParkedIn(tx: Transaction, conversationId: string): Promise<PipelineRunWithDefinition[]>;

  /**
   * Every `running` run created before `createdBefore`, oldest first: the
   * cutover's re-arm of the stages (design/stage-workflow.md → Cutover).
   */
  listRunningRuns(tx: Transaction, args: { createdBefore: Date }): Promise<PipelineRunRow[]>;

  /**
   * Park the run on the gate stage at `cursor`: `running` → `waiting_gate`,
   * phase `gate` at waiter 0. Conditional on `running` at `cursor` in phase
   * `none`, so a duplicate delivery, or one the run has moved past, is a no-op
   * `stale`.
   */
  parkAtGate(tx: Transaction, cursor: StageCursor): Promise<RunTransition>;

  /**
   * Move a run parked at `waiting_gate` on the gate and waiter `from` names to
   * that gate's next waiter. Whoever moves it owes that waiter's
   * `pipeline/gate.pending` in the same transaction.
   */
  nextGateWaiter(tx: Transaction, from: GateWaiterCursor): Promise<NextGateWaiter>;

  /**
   * Claim the gate a run is parked on for one resolution: flip
   * `waiting_gate → running`, record `claim` as the run's gate resolution and
   * clear the phase and its checkpoint, in one statement under the row lock. A
   * run that isn't parked is `stale` and keeps whatever claim it already
   * carries.
   */
  claimGate(tx: Transaction, id: string, claim: GateResolution): Promise<RunTransition>;

  /**
   * Record `output` for the stage `from` (when it declares one) and move the
   * cursor to `to`, status `running`. Conditional on the row sitting at
   * `from` — a retried persist that already advanced returns `stale`.
   */
  advanceStage(
    tx: Transaction,
    params: {
      runId: string;
      from: StagePosition;
      output: StageArtifact | null;
      to: StagePosition;
    },
  ): Promise<RunAdvance>;

  /** Record the final stage's `output` and mark the run `completed`. */
  completeRun(
    tx: Transaction,
    params: { runId: string; from: StagePosition; output: StageArtifact | null },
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

/** The columns a run opens with. */
function newRun(params: OpenRunParams) {
  return {
    definitionId: params.definitionId,
    conversationId: params.conversationId,
    status: "running" as const,
    currentStage: params.stage.id,
    stageIndex: params.stage.index,
    iteration: 0,
    originTurnId: params.originTurnId,
    stagePhase: "none" as const,
    stageOutputs: {},
  };
}

function cursorOf({ status, stageIndex, iteration }: RunCursor): RunCursor {
  return { status, stageIndex, iteration };
}

export function isAt(
  row: Pick<RunCursor, "stageIndex" | "iteration">,
  cursor: Pick<StageCursor, "stageIndex" | "iteration">,
): boolean {
  return row.stageIndex === cursor.stageIndex && row.iteration === cursor.iteration;
}

function gateCheckpoint(
  { stageIndex, iteration }: Pick<RunCursor, "stageIndex" | "iteration">,
  waiter: number,
): StageCheckpoint {
  return { kind: "gate", stageIndex, iteration, waiter };
}

export class DrizzlePipelineRunStore implements PipelineRunStore {
  async createRun(tx: Transaction, params: OpenRunParams): Promise<PipelineRunRow> {
    return single(await tx.insert(pipelineRuns).values(newRun(params)).returning());
  }

  async insertOrRecoverRun(
    tx: Transaction,
    params: OpenRunParams & { idempotencyKey: string },
  ): Promise<{ kind: "new" | "recovered"; row: PipelineRunRow }> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(pipelineRuns)
      .values({ ...newRun(params), idempotencyKey: params.idempotencyKey })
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

  async listRunsParkedIn(
    tx: Transaction,
    conversationId: string,
  ): Promise<PipelineRunWithDefinition[]> {
    return tx
      .select({ run: pipelineRuns, definition: pipelineDefinitions })
      .from(pipelineRuns)
      .innerJoin(pipelineDefinitions, eq(pipelineRuns.definitionId, pipelineDefinitions.id))
      .where(
        and(
          eq(pipelineRuns.status, "waiting_gate"),
          eq(pipelineRuns.conversationId, conversationId),
        ),
      )
      .orderBy(asc(pipelineRuns.createdAt), asc(pipelineRuns.id));
  }

  async listRunningRuns(tx: Transaction, args: { createdBefore: Date }): Promise<PipelineRunRow[]> {
    return tx
      .select()
      .from(pipelineRuns)
      .where(
        and(eq(pipelineRuns.status, "running"), lt(pipelineRuns.createdAt, args.createdBefore)),
      )
      .orderBy(asc(pipelineRuns.createdAt), asc(pipelineRuns.id));
  }

  async parkAtGate(tx: Transaction, cursor: StageCursor): Promise<RunTransition> {
    const row = await this.#lockCursor(tx, cursor.runId);
    if (!row) return { kind: "not_found" as const };
    if (row.status !== "running" || row.stagePhase !== "none" || !isAt(row, cursor)) {
      return { kind: "stale" as const, ...cursorOf(row) };
    }
    await tx
      .update(pipelineRuns)
      .set({ status: "waiting_gate", stagePhase: "gate", stageCheckpoint: gateCheckpoint(row, 0) })
      .where(eq(pipelineRuns.id, cursor.runId));
    return { kind: "transitioned" as const };
  }

  async nextGateWaiter(tx: Transaction, from: GateWaiterCursor): Promise<NextGateWaiter> {
    const row = await this.#lockCursor(tx, from.runId);
    if (!row) return { kind: "not_found" as const };
    const current = parkedGateWaiter(row);
    if (current === null) return { kind: "not_parked" as const, status: row.status };
    if (!isAt(row, from)) {
      const { stageIndex, iteration } = row;
      return { kind: "gate_moved" as const, stageIndex, iteration };
    }
    if (current !== from.waiter) return { kind: "superseded" as const, waiter: current };
    const waiter = current + 1;
    await tx
      .update(pipelineRuns)
      .set({ stageCheckpoint: gateCheckpoint(row, waiter) })
      .where(eq(pipelineRuns.id, from.runId));
    return { kind: "moved" as const, waiter };
  }

  async claimGate(tx: Transaction, id: string, claim: GateResolution): Promise<RunTransition> {
    const row = await this.#lockCursor(tx, id);
    if (!row) return { kind: "not_found" as const };
    if (row.status !== "waiting_gate") return { kind: "stale" as const, ...cursorOf(row) };
    // The CHECK holds per statement and admits no `running` row in phase
    // `gate`, so the flip and the reset are one UPDATE.
    await tx
      .update(pipelineRuns)
      .set({ status: "running", gateResolution: claim, stagePhase: "none", stageCheckpoint: null })
      .where(eq(pipelineRuns.id, id));
    return { kind: "transitioned" as const };
  }

  /**
   * Row-lock a run and read what the gate transitions guard on. The lock makes
   * two transitions of one run serialize: the second raises `40001` once the
   * first commits, and reads the first's state when the transactor retries it.
   */
  async #lockCursor(tx: Transaction, id: string) {
    const rows = await tx
      .select({
        status: pipelineRuns.status,
        stageIndex: pipelineRuns.stageIndex,
        iteration: pipelineRuns.iteration,
        stagePhase: pipelineRuns.stagePhase,
        stageCheckpoint: pipelineRuns.stageCheckpoint,
      })
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, id))
      .limit(1)
      .for("update");
    return rows[0];
  }

  async advanceStage(
    tx: Transaction,
    params: {
      runId: string;
      from: StagePosition;
      output: StageArtifact | null;
      to: StagePosition;
    },
  ): Promise<RunAdvance> {
    return this.#recordAndMove(tx, params, { to: params.to, status: "running" });
  }

  async completeRun(
    tx: Transaction,
    params: { runId: string; from: StagePosition; output: StageArtifact | null },
  ): Promise<RunAdvance> {
    // The cursor stays on the final stage — the run is terminal, so its only
    // remaining job is to point at what produced the result.
    return this.#recordAndMove(tx, params, { to: params.from, status: "completed" });
  }

  /**
   * Shared read-merge-write for `advanceStage` / `completeRun`. `.for("update")`
   * row-locks so a duplicate delivery for the same run serializes; the
   * `running` and `stage_index` guards make a retried persist idempotent.
   * `running` matters twice over: the terminal paths leave the cursor
   * untouched, so a stage.due replay after a cancel/fail would otherwise match
   * `from` and resurrect the run, and a run parked at `waiting_gate` on `from`
   * leaves only through a gate claim.
   */
  async #recordAndMove(
    tx: Transaction,
    { runId, from, output }: { runId: string; from: StagePosition; output: StageArtifact | null },
    move: { to: StagePosition; status: PipelineRunStatus },
  ): Promise<RunAdvance> {
    const rows = await tx
      .select({
        status: pipelineRuns.status,
        stageIndex: pipelineRuns.stageIndex,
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
    if (row.status !== "running" || row.stageIndex !== from.index) {
      return { kind: "stale" as const, ...cursorOf(row) };
    }
    const stageOutputs =
      output === null ? row.stageOutputs : { ...row.stageOutputs, [from.id]: output };
    await tx
      .update(pipelineRuns)
      .set({
        stageOutputs,
        currentStage: move.to.id,
        stageIndex: move.to.index,
        status: move.status,
      })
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
        stageIndex: pipelineRuns.stageIndex,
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
