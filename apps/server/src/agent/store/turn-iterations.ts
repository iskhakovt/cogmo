import { and, asc, eq, inArray, isNull, lt, type SQL } from "drizzle-orm";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import type { ToolUseBlock } from "../../llm/types.js";
import {
  type TurnDegradeReasonValue,
  type TurnIterationOutcomeValue,
  type TurnStatusValue,
  type TurnToolOutcomeValue,
  type TurnToolSyntheticReasonValue,
  turnIterations,
  turns,
  turnToolResults,
} from "./schema.js";

type DrainedOutcome = Extract<TurnIterationOutcomeValue, { kind: "drained" }>;
/**
 * What an attempt streamed before no response drained: its ledger, and its
 * head once a request was sent.
 */
export type PartialOutcome = Extract<TurnIterationOutcomeValue, { kind: "partial" }>;

interface IterationFields {
  turnId: string;
  iteration: number;
  /** The lease that last claimed the row. */
  lease: number;
  createdAt: Date;
}

/**
 * One iteration of a turn, by state (design/turn-workflow.md → Iteration).
 * A `degraded` iteration keeps the drained response only for a Class D trip.
 */
export type TurnIteration =
  | (IterationFields & { status: "open" })
  | (IterationFields & { status: "awaiting_tools" | "completed"; outcome: DrainedOutcome })
  | (IterationFields & {
      status: "degraded";
      degradeReason: TurnDegradeReasonValue;
      outcome: DrainedOutcome | PartialOutcome;
      apology: string | null;
    })
  | (IterationFields & { status: "interrupted"; outcome: PartialOutcome })
  | (IterationFields & { status: "failed"; outcome: TurnIterationOutcomeValue | null });

interface ToolResultFields {
  turnId: string;
  iteration: number;
  /** The call's index among the iteration's `tool_use` blocks. */
  position: number;
  lease: number;
  toolUseId: string;
  toolName: string;
  createdAt: Date;
}

type SettledToolOutcome = Extract<TurnToolOutcomeValue, { kind: "ok" | "rejected" | "error" }>;

/** One tool call of an iteration, by state (design/turn-workflow.md → Tool call). */
export type TurnToolResult =
  | (ToolResultFields & { status: "started" })
  | (ToolResultFields & {
      status: "settled";
      outcome: SettledToolOutcome | { kind: "unknown" };
    })
  | (ToolResultFields & {
      status: "synthetic";
      outcome: Extract<TurnToolOutcomeValue, { kind: "synthetic" }>;
      syntheticReason: TurnToolSyntheticReasonValue;
    });

/** An iteration with its tool results in position order. */
export interface TurnIterationWithResults {
  iteration: TurnIteration;
  toolResults: ReadonlyArray<TurnToolResult>;
}

/**
 * The turn's guard missed: the turn is not `open`, or is `open` at a
 * generation past the lease's, or, for a write the interrupt makes, carries no
 * request (`turn_stale`, with the status found), or no turn or row has the key
 * (`not_found`).
 */
type GuardMiss = { kind: "turn_stale"; status: TurnStatusValue } | { kind: "not_found" };

/** A guard's read of a runnable turn, with the interrupt request it carries. */
interface OpenTurn {
  kind: "open";
  interruptWakeId: string | null;
}

/** The pause generation a lease, `10 × generation + attempt`, was taken at. */
export function leaseGeneration(lease: number): number {
  return Math.floor(lease / 10);
}

/** A bound between pause generations: every lease of `generation` is above it, every earlier one below. */
export function generationFloor(generation: number): number {
  return 10 * generation;
}

/** A guarded write on an iteration. `stale` carries the row as found. */
export type IterationTransition =
  | { kind: "transitioned"; iteration: TurnIteration }
  | { kind: "stale"; iteration: TurnIteration }
  | GuardMiss;

/** `recordIterationOutcome`'s write. `interrupt_requested`: the turn carries an interrupt request. */
export type OutcomeTransition = IterationTransition | { kind: "interrupt_requested" };

/**
 * `llmIteration`'s claim. `out_of_order`: the previous iteration is not
 * `completed`; `interrupt_requested`: the turn carries an interrupt request.
 */
export type ClaimIterationOutcome =
  | { kind: "claimed"; iteration: TurnIteration }
  | { kind: "stale"; iteration: TurnIteration }
  | { kind: "out_of_order"; previous: TurnIteration["status"] | null }
  | { kind: "interrupt_requested" }
  | GuardMiss;

/** {@link TurnIterationStore.holdIteration}'s answer. */
export type IterationHold =
  { kind: "held" } | { kind: "stale"; iteration: TurnIteration } | GuardMiss;

/** A guarded write on a tool call. `iteration_stale`: the iteration is not `awaiting_tools`. */
export type ToolCallTransition =
  | { kind: "transitioned"; toolResult: TurnToolResult }
  | { kind: "stale"; toolResult: TurnToolResult }
  | { kind: "iteration_stale"; iteration: TurnIteration }
  | GuardMiss;

/** Fail's closing of the turn's rows; `turn_stale` when the turn is not `failed`. */
export type CloseFailedTurnRowsOutcome =
  { kind: "closed"; iterations: number; toolCalls: number } | GuardMiss;

/**
 * The interrupt's closing of the turn's rows: the iterations and tool rows it
 * wrote; `turn_stale` when the turn is not held with a request.
 */
export type CloseInterruptedTurnRowsOutcome =
  { kind: "closed"; iterations: number; toolCalls: number } | GuardMiss;

/** A position the response intercepted: answered without running its handler. */
export interface InterceptedToolCall {
  position: number;
  reason: Exclude<TurnToolSyntheticReasonValue, "not_started">;
  /** The result the model reads. */
  content: string;
}

/** Where `llmIteration` takes an `open` iteration it holds the lease of. */
export type IterationVerdict =
  | {
      status: "awaiting_tools";
      outcome: DrainedOutcome;
      intercepted: ReadonlyArray<InterceptedToolCall>;
    }
  | { status: "completed"; outcome: DrainedOutcome }
  | { status: "degraded"; reason: "stuck_loop" | "stuck_loop_cumulative"; outcome: DrainedOutcome }
  | {
      status: "degraded";
      reason: Exclude<
        TurnDegradeReasonValue,
        "stuck_loop" | "stuck_loop_cumulative" | "iteration_cap"
      >;
      outcome: PartialOutcome;
    };

/** Where `completeIteration` takes an `awaiting_tools` iteration. */
export type IterationClose =
  { status: "completed" } | { status: "degraded"; reason: "stuck_loop" | "stuck_loop_cumulative" };

/**
 * The `turn_iterations` and `turn_tool_results` rows
 * (design/turn-workflow.md → States). Every write but
 * {@link TurnIterationStore.closeFailedTurnRows} first reads the turn
 * `FOR SHARE` and writes nothing unless it is `open`, and a leased write
 * nothing unless its lease is of the turn's generation (`turns.pauses`) or a
 * later one, so a write that commits after Fail reads the terminal status,
 * directly or through the `40001` its share lock raises, and one of an
 * attempt from before a resume reads the turn past its generation. Each
 * takes the rows in the lock order: the turn, the iteration, its tool rows.
 * A lease is `10 × generation + attempt` (design/turn-workflow.md → Units).
 *
 * @public Consumed by the turn's use cases from build step 4.
 */
export interface TurnIterationStore {
  getTurnIteration(
    tx: Transaction,
    turnId: string,
    iteration: number,
  ): Promise<TurnIteration | undefined>;

  /** The turn's iterations in order, each with its tool results in position order. */
  listTurnIterations(
    tx: Transaction,
    turnId: string,
  ): Promise<ReadonlyArray<TurnIterationWithResults>>;

  /**
   * Claim iteration `iteration` under `lease`: insert it `open`, or take an
   * `open` row from a smaller lease. Iteration 1, or one after a `completed`
   * iteration. `stale` when the row is past `open` or held by a lease at least
   * as large, so an attempt claims once: a re-claim under its own lease is `stale`.
   * `interrupt_requested`, writing nothing, when the turn read `FOR SHARE`
   * carries a request: an exit whose snapshot predates the claim's commit
   * would not see the row.
   */
  claimIteration(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number },
  ): Promise<ClaimIterationOutcome>;

  /**
   * Whether `lease` holds iteration `iteration` of an open turn, writing
   * nothing: the turn, then the row, read `FOR SHARE`, so a Fail or a larger
   * lease's claim committed after the caller's snapshot raises `40001`, and
   * one that comes later waits for the caller's commit. `stale` carries the
   * row as found.
   */
  holdIteration(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number },
  ): Promise<IterationHold>;

  /**
   * `open` → the verdict, `WHERE status = 'open' AND lease = lease`; an
   * `awaiting_tools` verdict writes its intercepted positions `synthetic`
   * under the same lease. `interrupt_requested`, writing nothing, when the
   * turn read `FOR SHARE` carries a request: the read and `requestInterrupt`'s
   * update conflict, so an outcome committed before the request is one the
   * workflow reads, and one after it never reaches a row the exit closes.
   */
  recordIterationOutcome(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number; verdict: IterationVerdict },
  ): Promise<OutcomeTransition>;

  /**
   * `awaiting_tools` → `completed`, or `degraded` on a Class D trip. Either
   * close settles each `started` position `unknown` and writes each position
   * with no row `synthetic` `not_started` under `lease` with
   * `notStartedContent`, so every position has a row.
   */
  completeIteration(
    tx: Transaction,
    args: {
      turnId: string;
      iteration: number;
      lease: number;
      close: IterationClose;
      notStartedContent: string;
    },
  ): Promise<IterationTransition>;

  /**
   * The iteration cap's row: `iteration`, one past the cap, inserted
   * `degraded` (`iteration_cap`) with an empty `partial` outcome. A replay
   * returns the stored row.
   */
  insertCapIteration(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number },
  ): Promise<IterationTransition>;

  /** The degraded reply's apology, written once: `WHERE status = 'degraded' AND apology IS NULL`. */
  setIterationApology(
    tx: Transaction,
    args: { turnId: string; iteration: number; apology: string },
  ): Promise<IterationTransition>;

  /**
   * Claim a tool call under `lease`: insert its `started` row, the tool-start
   * marker, or take a `started` row from a smaller lease. The iteration is read
   * `FOR SHARE` as `awaiting_tools`; the call's id and name come from its
   * stored response. `stale` when the row is settled, synthetic, or held by a
   * lease at least as large, so an attempt claims once: a re-claim under its
   * own lease is `stale`.
   */
  startToolCall(
    tx: Transaction,
    args: { turnId: string; iteration: number; position: number; lease: number },
  ): Promise<ToolCallTransition>;

  /** `started` → `settled` with the handler's outcome, `WHERE status = 'started' AND lease = lease`. */
  settleToolCall(
    tx: Transaction,
    args: {
      turnId: string;
      iteration: number;
      position: number;
      lease: number;
      outcome: SettledToolOutcome;
    },
  ): Promise<ToolCallTransition>;

  /**
   * An interrupted attempt's fragment: `open` → `interrupted` with what it
   * streamed, `WHERE status = 'open' AND lease = lease`, on a turn read
   * `FOR SHARE` as `open` with a request and at the lease's generation or an
   * earlier one. A turn with no request reads `turn_stale`, so a cancel that
   * is no interrupt writes nothing.
   */
  recordInterruptedFragment(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number; fragment: PartialOutcome },
  ): Promise<IterationTransition>;

  /**
   * The interrupt's writes on a held turn's rows, in its transaction, which
   * holds the turn `FOR UPDATE` with a request: the last iteration `open` →
   * `interrupted` with an empty fragment, or `awaiting_tools` → `completed`,
   * each `started` position `settled` `unknown` and each position with no row
   * `synthetic` `not_started` under `lease` with `notStartedContent`. A stored
   * fragment, a `completed` iteration and a `degraded` one are left as they
   * are. A `failed` one, which only Fail's close writes on a turn it makes
   * terminal, or an earlier iteration not `completed`, which a claim refuses,
   * is a bug.
   */
  closeInterruptedTurnRows(
    tx: Transaction,
    args: { turnId: string; lease: number; notStartedContent: string },
  ): Promise<CloseInterruptedTurnRowsOutcome>;

  /**
   * Fail's writes on a `failed` turn's rows, in Fail's transaction: `open`,
   * `awaiting_tools` and `interrupted` iterations to `failed`, `started` tool
   * calls to `settled` `unknown`.
   */
  closeFailedTurnRows(tx: Transaction, turnId: string): Promise<CloseFailedTurnRowsOutcome>;
}

type IterationRow = typeof turnIterations.$inferSelect;
type ToolResultRow = typeof turnToolResults.$inferSelect;

/** A row whose CHECKs held when it was written; anything else is a bug. */
function invariant(what: string): never {
  throw new Error(`${what}: violates its CHECKs`);
}

function rowToIteration(row: IterationRow): TurnIteration {
  const fields: IterationFields = {
    turnId: row.turnId,
    iteration: row.iteration,
    lease: row.lease,
    createdAt: row.createdAt,
  };
  const at = `iteration ${row.iteration} of turn ${row.turnId}`;
  return match(row.status)
    .returnType<TurnIteration>()
    .with("open", () => ({ ...fields, status: "open" }))
    .with("awaiting_tools", "completed", (status) => ({
      ...fields,
      status,
      outcome: drainedOf(row.outcome, at),
    }))
    .with("degraded", () => {
      if (row.outcome === null || row.degradeReason === null) return invariant(at);
      return {
        ...fields,
        status: "degraded",
        degradeReason: row.degradeReason,
        outcome: row.outcome,
        apology: row.apology,
      };
    })
    .with("interrupted", () => ({
      ...fields,
      status: "interrupted",
      outcome: partialOf(row.outcome, at),
    }))
    .with("failed", () => ({ ...fields, status: "failed", outcome: row.outcome }))
    .exhaustive();
}

function rowToToolResult(row: ToolResultRow): TurnToolResult {
  const fields: ToolResultFields = {
    turnId: row.turnId,
    iteration: row.iteration,
    position: row.position,
    lease: row.lease,
    toolUseId: row.toolUseId,
    toolName: row.toolName,
    createdAt: row.createdAt,
  };
  const at = `tool call ${row.position} of iteration ${row.iteration} of turn ${row.turnId}`;
  const { outcome, syntheticReason } = row;
  return match(row.status)
    .returnType<TurnToolResult>()
    .with("started", () => ({ ...fields, status: "started" }))
    .with("settled", () =>
      match(outcome)
        .returnType<TurnToolResult>()
        .with({ kind: P.union("ok", "rejected", "error", "unknown") }, (settled) => ({
          ...fields,
          status: "settled",
          outcome: settled,
        }))
        .with({ kind: "synthetic" }, null, () => invariant(at))
        .exhaustive(),
    )
    .with("synthetic", () =>
      match(outcome)
        .returnType<TurnToolResult>()
        .with({ kind: "synthetic" }, (synthetic) => ({
          ...fields,
          status: "synthetic",
          outcome: synthetic,
          syntheticReason: syntheticReason ?? invariant(at),
        }))
        .with({ kind: P.union("ok", "rejected", "error", "unknown") }, null, () => invariant(at))
        .exhaustive(),
    )
    .exhaustive();
}

/** A stored outcome its status requires to be `drained`. */
function drainedOf(outcome: TurnIterationOutcomeValue | null, at: string): DrainedOutcome {
  return match(outcome)
    .returnType<DrainedOutcome>()
    .with({ kind: "drained" }, (drained) => drained)
    .with({ kind: "partial" }, null, () => invariant(at))
    .exhaustive();
}

/** A stored outcome its status requires to be `partial`. */
function partialOf(outcome: TurnIterationOutcomeValue | null, at: string): PartialOutcome {
  return match(outcome)
    .returnType<PartialOutcome>()
    .with({ kind: "partial" }, (partial) => partial)
    .with({ kind: "drained" }, null, () => invariant(at))
    .exhaustive();
}

/** The response's tool calls, by position. */
function toolCalls(outcome: DrainedOutcome): ReadonlyArray<ToolUseBlock> {
  return outcome.content.filter((block) => block.type === "tool_use");
}

/** The call at `position`; a position past the response's calls is a bug. */
function callAt(calls: ReadonlyArray<ToolUseBlock>, position: number, at: string): ToolUseBlock {
  const call = calls[position];
  if (call === undefined) throw new Error(`${at}: no tool call at position ${position}`);
  return call;
}

/** `a AND b`, where a guard needs a defined condition. */
function both(a: SQL, b: SQL): SQL {
  const condition = and(a, b);
  if (condition === undefined) throw new Error("and() of two conditions is defined");
  return condition;
}

function iterationKey(turnId: string, iteration: number) {
  return and(eq(turnIterations.turnId, turnId), eq(turnIterations.iteration, iteration));
}

function toolResultKey(turnId: string, iteration: number, position: number) {
  return and(
    eq(turnToolResults.turnId, turnId),
    eq(turnToolResults.iteration, iteration),
    eq(turnToolResults.position, position),
  );
}

/**
 * An `awaiting_tools` iteration's close, in the transaction that moves it
 * past `awaiting_tools`: each `started` position `settled` `unknown`, and each
 * position with no row `synthetic` `not_started` under `lease`. Returns how
 * many tool rows it wrote.
 */
async function closeToolRows(
  tx: Transaction,
  args: {
    turnId: string;
    iteration: number;
    lease: number;
    response: DrainedOutcome;
    notStartedContent: string;
  },
): Promise<number> {
  const { turnId, iteration, lease, response } = args;
  const settled = await tx
    .update(turnToolResults)
    .set({ status: "settled", outcome: { kind: "unknown" } })
    .where(
      and(
        eq(turnToolResults.turnId, turnId),
        eq(turnToolResults.iteration, iteration),
        eq(turnToolResults.status, "started"),
      ),
    )
    .returning({ position: turnToolResults.position });
  const held = await tx
    .select({ position: turnToolResults.position })
    .from(turnToolResults)
    .where(and(eq(turnToolResults.turnId, turnId), eq(turnToolResults.iteration, iteration)));
  const heldPositions = new Set(held.map((row) => row.position));
  const missing = toolCalls(response).flatMap((block, position) =>
    heldPositions.has(position) ? [] : [{ block, position }],
  );
  if (missing.length > 0) {
    await tx
      .insert(turnToolResults)
      .values(
        missing.map(({ block, position }) => ({
          turnId,
          iteration,
          position,
          lease,
          toolUseId: block.id,
          toolName: block.name,
          status: "synthetic" as const,
          outcome: { kind: "synthetic" as const, content: args.notStartedContent },
          syntheticReason: "not_started" as const,
        })),
      )
      .onConflictDoUpdate({
        target: [turnToolResults.turnId, turnToolResults.iteration, turnToolResults.position],
        set: { turnId },
      });
  }
  return settled.length + missing.length;
}

export class DrizzleTurnIterationStore implements TurnIterationStore {
  async getTurnIteration(
    tx: Transaction,
    turnId: string,
    iteration: number,
  ): Promise<TurnIteration | undefined> {
    const [row] = await tx.select().from(turnIterations).where(iterationKey(turnId, iteration));
    return row === undefined ? undefined : rowToIteration(row);
  }

  async listTurnIterations(
    tx: Transaction,
    turnId: string,
  ): Promise<ReadonlyArray<TurnIterationWithResults>> {
    const iterations = await tx
      .select()
      .from(turnIterations)
      .where(eq(turnIterations.turnId, turnId))
      .orderBy(asc(turnIterations.iteration));
    const results = await tx
      .select()
      .from(turnToolResults)
      .where(eq(turnToolResults.turnId, turnId))
      .orderBy(asc(turnToolResults.iteration), asc(turnToolResults.position));
    const byIteration = R.groupBy(results, (row) => row.iteration);
    return iterations.map((row) => ({
      iteration: rowToIteration(row),
      toolResults: (byIteration[row.iteration] ?? []).map(rowToToolResult),
    }));
  }

  async claimIteration(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number },
  ): Promise<ClaimIterationOutcome> {
    const { turnId, iteration, lease } = args;
    const open = await this.#openTurn(tx, turnId, lease);
    if (open.kind !== "open") return open;
    // A request committed after this read waits on the share lock, so the exit's snapshot holds this claim.
    if (open.interruptWakeId !== null) return { kind: "interrupt_requested" };
    if (iteration > 1) {
      const previous = await this.getTurnIteration(tx, turnId, iteration - 1);
      const outOfOrder = match(previous?.status ?? null)
        .returnType<ClaimIterationOutcome | null>()
        .with("completed", () => null)
        .with(null, "open", "awaiting_tools", "degraded", "interrupted", "failed", (status) => ({
          kind: "out_of_order",
          previous: status,
        }))
        .exhaustive();
      if (outOfOrder !== null) return outOfOrder;
    }
    const [claimed] = await tx
      .insert(turnIterations)
      .values({ turnId, iteration, lease, status: "open" })
      .onConflictDoUpdate({
        target: [turnIterations.turnId, turnIterations.iteration],
        set: { lease },
        setWhere: both(eq(turnIterations.status, "open"), lt(turnIterations.lease, lease)),
      })
      .returning();
    if (claimed !== undefined) return { kind: "claimed", iteration: rowToIteration(claimed) };
    return { kind: "stale", iteration: await this.#iteration(tx, turnId, iteration) };
  }

  async holdIteration(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number },
  ): Promise<IterationHold> {
    const { turnId, iteration, lease } = args;
    const open = await this.#openTurn(tx, turnId, lease);
    if (open.kind !== "open") return open;
    const [row] = await tx
      .select()
      .from(turnIterations)
      .where(iterationKey(turnId, iteration))
      .for("share");
    if (row === undefined) return { kind: "not_found" };
    const found = rowToIteration(row);
    return found.status === "open" && found.lease === lease
      ? { kind: "held" }
      : { kind: "stale", iteration: found };
  }

  async recordIterationOutcome(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number; verdict: IterationVerdict },
  ): Promise<OutcomeTransition> {
    const { turnId, iteration, lease, verdict } = args;
    const open = await this.#openTurn(tx, turnId, lease);
    if (open.kind !== "open") return open;
    if (open.interruptWakeId !== null) return { kind: "interrupt_requested" };
    const [written] = await tx
      .update(turnIterations)
      .set({
        status: verdict.status,
        outcome: verdict.outcome,
        degradeReason: match(verdict)
          .with({ status: "degraded" }, ({ reason }) => reason)
          .with({ status: P.union("awaiting_tools", "completed") }, () => null)
          .exhaustive(),
      })
      .where(
        and(
          iterationKey(turnId, iteration),
          eq(turnIterations.status, "open"),
          eq(turnIterations.lease, lease),
        ),
      )
      .returning();
    if (written === undefined) return this.#staleIteration(tx, turnId, iteration);
    const awaiting = match(verdict)
      .with({ status: "awaiting_tools" }, (to) => to)
      .with({ status: P.union("completed", "degraded") }, () => null)
      .exhaustive();
    if (awaiting !== null && awaiting.intercepted.length > 0) {
      const calls = toolCalls(awaiting.outcome);
      const at = `iteration ${iteration} of turn ${turnId}`;
      await tx
        .insert(turnToolResults)
        .values(
          awaiting.intercepted.map((call) => {
            const block = callAt(calls, call.position, at);
            return {
              turnId,
              iteration,
              position: call.position,
              lease,
              toolUseId: block.id,
              toolName: block.name,
              status: "synthetic" as const,
              outcome: { kind: "synthetic" as const, content: call.content },
              syntheticReason: call.reason,
            };
          }),
        )
        .onConflictDoUpdate({
          target: [turnToolResults.turnId, turnToolResults.iteration, turnToolResults.position],
          set: { turnId },
        });
    }
    return { kind: "transitioned", iteration: rowToIteration(written) };
  }

  async completeIteration(
    tx: Transaction,
    args: {
      turnId: string;
      iteration: number;
      lease: number;
      close: IterationClose;
      notStartedContent: string;
    },
  ): Promise<IterationTransition> {
    const { turnId, iteration, lease, close } = args;
    const open = await this.#openTurn(tx, turnId, lease);
    if (open.kind !== "open") return open;
    const [written] = await tx
      .update(turnIterations)
      .set({
        status: close.status,
        degradeReason: match(close)
          .with({ status: "degraded" }, ({ reason }) => reason)
          .with({ status: "completed" }, () => null)
          .exhaustive(),
      })
      .where(and(iterationKey(turnId, iteration), eq(turnIterations.status, "awaiting_tools")))
      .returning();
    if (written === undefined) return this.#staleIteration(tx, turnId, iteration);
    // An `awaiting_tools` row holds a drained response, which the close keeps.
    const response = drainedOf(written.outcome, `iteration ${iteration} of turn ${turnId}`);
    await closeToolRows(tx, {
      turnId,
      iteration,
      lease,
      response,
      notStartedContent: args.notStartedContent,
    });
    return { kind: "transitioned", iteration: rowToIteration(written) };
  }

  async insertCapIteration(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number },
  ): Promise<IterationTransition> {
    const { turnId, iteration, lease } = args;
    const open = await this.#openTurn(tx, turnId, lease);
    if (open.kind !== "open") return open;
    const row = single(
      await tx
        .insert(turnIterations)
        .values({
          turnId,
          iteration,
          lease,
          status: "degraded",
          degradeReason: "iteration_cap",
          outcome: { kind: "partial", emitted: { text: "", toolUseIds: [] } },
        })
        .onConflictDoUpdate({
          target: [turnIterations.turnId, turnIterations.iteration],
          set: { turnId },
        })
        .returning(),
    );
    // Only this method writes past the cap, and Fail leaves a degraded row as it is.
    return match(rowToIteration(row))
      .returnType<IterationTransition>()
      .with({ status: "degraded", degradeReason: "iteration_cap" }, (stored) => ({
        kind: "transitioned",
        iteration: stored,
      }))
      .with(
        {
          status: P.union(
            "open",
            "awaiting_tools",
            "completed",
            "degraded",
            "interrupted",
            "failed",
          ),
        },
        () => {
          throw new Error(`iteration ${iteration} of turn ${turnId}: not the cap's row`);
        },
      )
      .exhaustive();
  }

  async setIterationApology(
    tx: Transaction,
    args: { turnId: string; iteration: number; apology: string },
  ): Promise<IterationTransition> {
    const { turnId, iteration, apology } = args;
    const open = await this.#openTurn(tx, turnId, null);
    if (open.kind !== "open") return open;
    const [written] = await tx
      .update(turnIterations)
      .set({ apology })
      .where(
        and(
          iterationKey(turnId, iteration),
          eq(turnIterations.status, "degraded"),
          isNull(turnIterations.apology),
        ),
      )
      .returning();
    if (written === undefined) return this.#staleIteration(tx, turnId, iteration);
    return { kind: "transitioned", iteration: rowToIteration(written) };
  }

  async startToolCall(
    tx: Transaction,
    args: { turnId: string; iteration: number; position: number; lease: number },
  ): Promise<ToolCallTransition> {
    const { turnId, iteration, position, lease } = args;
    const open = await this.#openTurn(tx, turnId, lease);
    if (open.kind !== "open") return open;
    const [iterationRow] = await tx
      .select()
      .from(turnIterations)
      .where(iterationKey(turnId, iteration))
      .for("share");
    if (iterationRow === undefined) return { kind: "not_found" };
    const held = rowToIteration(iterationRow);
    const response = match(held)
      .with({ status: "awaiting_tools" }, (awaiting) => awaiting.outcome)
      .with(
        { status: P.union("open", "completed", "degraded", "interrupted", "failed") },
        () => null,
      )
      .exhaustive();
    if (response === null) return { kind: "iteration_stale", iteration: held };
    const call = callAt(toolCalls(response), position, `iteration ${iteration} of turn ${turnId}`);
    const [claimed] = await tx
      .insert(turnToolResults)
      .values({
        turnId,
        iteration,
        position,
        lease,
        toolUseId: call.id,
        toolName: call.name,
        status: "started",
      })
      .onConflictDoUpdate({
        target: [turnToolResults.turnId, turnToolResults.iteration, turnToolResults.position],
        set: { lease },
        setWhere: both(eq(turnToolResults.status, "started"), lt(turnToolResults.lease, lease)),
      })
      .returning();
    if (claimed !== undefined)
      return { kind: "transitioned", toolResult: rowToToolResult(claimed) };
    return { kind: "stale", toolResult: await this.#toolResult(tx, turnId, iteration, position) };
  }

  async settleToolCall(
    tx: Transaction,
    args: {
      turnId: string;
      iteration: number;
      position: number;
      lease: number;
      outcome: SettledToolOutcome;
    },
  ): Promise<ToolCallTransition> {
    const { turnId, iteration, position, lease, outcome } = args;
    const open = await this.#openTurn(tx, turnId, lease);
    if (open.kind !== "open") return open;
    const [written] = await tx
      .update(turnToolResults)
      .set({ status: "settled", outcome })
      .where(
        and(
          toolResultKey(turnId, iteration, position),
          eq(turnToolResults.status, "started"),
          eq(turnToolResults.lease, lease),
        ),
      )
      .returning();
    if (written !== undefined)
      return { kind: "transitioned", toolResult: rowToToolResult(written) };
    const [found] = await tx
      .select()
      .from(turnToolResults)
      .where(toolResultKey(turnId, iteration, position));
    return found === undefined
      ? { kind: "not_found" }
      : { kind: "stale", toolResult: rowToToolResult(found) };
  }

  async recordInterruptedFragment(
    tx: Transaction,
    args: { turnId: string; iteration: number; lease: number; fragment: PartialOutcome },
  ): Promise<IterationTransition> {
    const { turnId, iteration, lease, fragment } = args;
    const [turn] = await tx
      .select({
        status: turns.status,
        pauses: turns.pauses,
        interruptWakeId: turns.interruptWakeId,
      })
      .from(turns)
      .where(eq(turns.id, turnId))
      .for("share");
    if (turn === undefined) return { kind: "not_found" };
    const miss = match(turn.status)
      .returnType<GuardMiss | null>()
      .with("open", (status) =>
        turn.interruptWakeId === null || leaseGeneration(lease) < turn.pauses
          ? { kind: "turn_stale", status }
          : null,
      )
      .with("paused", "completed", "interrupted", "failed", (status) => ({
        kind: "turn_stale",
        status,
      }))
      .exhaustive();
    if (miss !== null) return miss;
    const [written] = await tx
      .update(turnIterations)
      .set({ status: "interrupted", outcome: fragment })
      .where(
        and(
          iterationKey(turnId, iteration),
          eq(turnIterations.status, "open"),
          eq(turnIterations.lease, lease),
        ),
      )
      .returning();
    if (written === undefined) return this.#staleIteration(tx, turnId, iteration);
    return { kind: "transitioned", iteration: rowToIteration(written) };
  }

  async closeInterruptedTurnRows(
    tx: Transaction,
    args: { turnId: string; lease: number; notStartedContent: string },
  ): Promise<CloseInterruptedTurnRowsOutcome> {
    const { turnId, lease } = args;
    const [turn] = await tx
      .select({ status: turns.status, interruptWakeId: turns.interruptWakeId })
      .from(turns)
      .where(eq(turns.id, turnId));
    if (turn === undefined) return { kind: "not_found" };
    const miss = match(turn.status)
      .returnType<GuardMiss | null>()
      .with("open", "paused", (status) =>
        turn.interruptWakeId === null ? { kind: "turn_stale", status } : null,
      )
      .with("completed", "interrupted", "failed", (status) => ({ kind: "turn_stale", status }))
      .exhaustive();
    if (miss !== null) return miss;
    const rows = await tx
      .select()
      .from(turnIterations)
      .where(eq(turnIterations.turnId, turnId))
      .orderBy(asc(turnIterations.iteration))
      .for("update");
    const iterations = rows.map(rowToIteration);
    const last = iterations.at(-1);
    if (last === undefined) return { kind: "closed", iterations: 0, toolCalls: 0 };
    // A claim needs the iteration before it `completed`, so only the last can be anything else.
    const earlier = iterations.slice(0, -1).find((row) => row.status !== "completed");
    if (earlier !== undefined) {
      throw new Error(
        `iteration ${earlier.iteration} of turn ${turnId}: ${earlier.status}, not last`,
      );
    }
    const at = `iteration ${last.iteration} of turn ${turnId}`;
    return (
      match(last)
        .returnType<Promise<CloseInterruptedTurnRowsOutcome>>()
        .with({ status: "open" }, async () => {
          await tx
            .update(turnIterations)
            .set({
              status: "interrupted",
              outcome: { kind: "partial", emitted: { text: "", toolUseIds: [] } },
            })
            .where(and(iterationKey(turnId, last.iteration), eq(turnIterations.status, "open")));
          return { kind: "closed", iterations: 1, toolCalls: 0 };
        })
        .with({ status: "awaiting_tools" }, async ({ outcome }) => {
          await tx
            .update(turnIterations)
            .set({ status: "completed" })
            .where(
              and(
                iterationKey(turnId, last.iteration),
                eq(turnIterations.status, "awaiting_tools"),
              ),
            );
          const toolRows = await closeToolRows(tx, {
            turnId,
            iteration: last.iteration,
            lease,
            response: outcome,
            notStartedContent: args.notStartedContent,
          });
          return { kind: "closed", iterations: 1, toolCalls: toolRows };
        })
        // An ending or a degrade committed before the request: the transcript replay decides what stays.
        .with({ status: P.union("completed", "interrupted", "degraded") }, async () => ({
          kind: "closed",
          iterations: 0,
          toolCalls: 0,
        }))
        // Only Fail's close writes `failed`, in the transaction that makes the turn terminal.
        .with({ status: "failed" }, () => {
          throw new Error(`${at}: failed on a held turn`);
        })
        .exhaustive()
    );
  }

  async closeFailedTurnRows(tx: Transaction, turnId: string): Promise<CloseFailedTurnRowsOutcome> {
    const [turn] = await tx
      .select({ status: turns.status })
      .from(turns)
      .where(eq(turns.id, turnId));
    if (turn === undefined) return { kind: "not_found" };
    const miss = match(turn.status)
      .returnType<GuardMiss | null>()
      .with("failed", () => null)
      .with("open", "paused", "completed", "interrupted", (status) => ({
        kind: "turn_stale",
        status,
      }))
      .exhaustive();
    if (miss !== null) return miss;
    const iterations = await tx
      .update(turnIterations)
      .set({ status: "failed" })
      .where(
        and(
          eq(turnIterations.turnId, turnId),
          inArray(turnIterations.status, ["open", "awaiting_tools", "interrupted"]),
        ),
      )
      .returning({ iteration: turnIterations.iteration });
    const toolCallsClosed = await tx
      .update(turnToolResults)
      .set({ status: "settled", outcome: { kind: "unknown" } })
      .where(and(eq(turnToolResults.turnId, turnId), eq(turnToolResults.status, "started")))
      .returning({ position: turnToolResults.position });
    return {
      kind: "closed",
      iterations: iterations.length,
      toolCalls: toolCallsClosed.length,
    };
  }

  /**
   * The turn read `FOR SHARE`: `open`, with its request, when it is `open`
   * and `lease`, if any, is of the turn's generation or a later one; else the
   * miss. A lease of an earlier generation is a late attempt from before a
   * resume, and reads `turn_stale` with the turn `open`
   * (design/turn-workflow.md → Iteration).
   */
  async #openTurn(
    tx: Transaction,
    turnId: string,
    lease: number | null,
  ): Promise<GuardMiss | OpenTurn> {
    const [turn] = await tx
      .select({
        status: turns.status,
        pauses: turns.pauses,
        interruptWakeId: turns.interruptWakeId,
      })
      .from(turns)
      .where(eq(turns.id, turnId))
      .for("share");
    if (turn === undefined) return { kind: "not_found" };
    // A paused turn is not runnable (design/turn-workflow.md → Iteration).
    return match(turn.status)
      .returnType<GuardMiss | OpenTurn>()
      .with("open", (status) =>
        lease !== null && leaseGeneration(lease) < turn.pauses
          ? { kind: "turn_stale", status }
          : { kind: "open", interruptWakeId: turn.interruptWakeId },
      )
      .with("paused", "completed", "interrupted", "failed", (status) => ({
        kind: "turn_stale",
        status,
      }))
      .exhaustive();
  }

  /** A row the caller's write found or claimed: its absence is a bug. */
  async #iteration(tx: Transaction, turnId: string, iteration: number): Promise<TurnIteration> {
    const found = await this.getTurnIteration(tx, turnId, iteration);
    if (found === undefined) throw new Error(`iteration ${iteration} of turn ${turnId}: no row`);
    return found;
  }

  async #toolResult(
    tx: Transaction,
    turnId: string,
    iteration: number,
    position: number,
  ): Promise<TurnToolResult> {
    const [row] = await tx
      .select()
      .from(turnToolResults)
      .where(toolResultKey(turnId, iteration, position));
    if (row === undefined) {
      throw new Error(`tool call ${position} of iteration ${iteration} of turn ${turnId}: no row`);
    }
    return rowToToolResult(row);
  }

  /** A guarded iteration write that missed: the row as it stands, or `not_found`. */
  async #staleIteration(
    tx: Transaction,
    turnId: string,
    iteration: number,
  ): Promise<IterationTransition> {
    const found = await this.getTurnIteration(tx, turnId, iteration);
    return found === undefined ? { kind: "not_found" } : { kind: "stale", iteration: found };
  }
}
