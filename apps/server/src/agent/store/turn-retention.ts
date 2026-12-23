import { and, asc, eq, exists, gt, gte, inArray, lt, ne, not, notExists, or } from "drizzle-orm";
import { match, P } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { replyDeliveries } from "../../transport/store/schema.js";
import { GENERATED_OBJECT_TOOLS, type SettledToolCall } from "../generated-objects.js";
import { turnInputs, turnIterations, turnStatus, turns, turnToolResults } from "./schema.js";
import { TERMINAL } from "./turns.js";

/** Which terminal turns a sweep takes. */
export interface SweepCutoffs {
  /** A turn claimed before it is past retention; a turn failed `abandoned` needs no age. */
  createdBefore: Date;
  /**
   * A turn that called a tool of `GENERATED_OBJECT_TOOLS` waits until its
   * newest tool row was created before it: by then an attempt that outlived
   * the turn has normally ended, its object there to list.
   */
  toolRowsBefore: Date;
}

/** A terminal turn a sweep may take. */
export interface SweepableTurn {
  turnId: string;
  /** Whether it called a tool of `GENERATED_OBJECT_TOOLS`. */
  mayHoldObjects: boolean;
}

/** A turn's settled calls, or that it no longer has the rows that record them. */
export type SettledToolCallsRead =
  { kind: "present"; settled: ReadonlyArray<SettledToolCall> } | { kind: "gone" };

/** What one sweep of terminal turns deleted: the turns it swept and their delivery rows. */
export interface TerminalTurnSweep {
  turns: number;
  deliveries: number;
}

/** A `reply_deliveries` row older than the cutoff, with the workflow that owes it. */
export interface AgedDeliveryRow {
  deliveryId: string;
  ownerWorkflowId: string;
}

/**
 * The retention sweep's reads and deletes (design/turn-workflow.md →
 * Retention). `turns` rows are never deleted.
 */
export interface TurnRetentionStore {
  /**
   * Terminal turns that still have child rows or delivery rows past `owed`,
   * pass the cutoffs and have no `owed` reply row, whose delivery rebuilds
   * the reply from those rows: in id order past `afterId` (null from the
   * start), at most `limit`.
   */
  listSweepableTurns(
    tx: Transaction,
    args: SweepCutoffs & { afterId: string | null; limit: number },
  ): Promise<ReadonlyArray<SweepableTurn>>;

  /**
   * The settled tool calls of a turn `listSweepableTurns` reported as
   * `mayHoldObjects`, every outcome included; `gone` once it would report it
   * so no more, as after another sweep deleted its rows. One statement reads
   * the turn's conditions and its tool rows, which are only ever deleted
   * together, so `present` holds every settled call the turn will ever have.
   */
  readSettledToolCalls(
    tx: Transaction,
    args: SweepCutoffs & { turnId: string },
  ): Promise<SettledToolCallsRead>;

  /**
   * For each turn among `turnIds` that `listSweepableTurns` would still
   * return: deletes its tool results, iterations and inputs, and its reply's
   * delivery rows past `owed`. The turns are read `FOR SHARE` before any
   * delete.
   */
  sweepTerminalTurns(
    tx: Transaction,
    args: SweepCutoffs & { turnIds: ReadonlyArray<string> },
  ): Promise<TerminalTurnSweep>;

  /**
   * Delivery rows of any status created before `createdBefore`, in id order,
   * past `afterId` (null from the start), at most `limit`.
   */
  listAgedDeliveries(
    tx: Transaction,
    args: { createdBefore: Date; afterId: string | null; limit: number },
  ): Promise<ReadonlyArray<AgedDeliveryRow>>;

  /**
   * Deletes the rows among `deliveryIds` still created before
   * `createdBefore`; returns how many it deleted and how many of them were
   * still `owed`.
   */
  deleteAgedDeliveries(
    tx: Transaction,
    args: { deliveryIds: ReadonlyArray<string>; createdBefore: Date },
  ): Promise<{ deleted: number; owed: number }>;
}

const TERMINAL_STATUSES = turnStatus.enumValues.filter((status) => TERMINAL[status]);

/** The turns a sweep may take now; every read and delete of the terminal path goes through it. */
function sweepable(tx: Transaction, cutoffs: SweepCutoffs) {
  const delivery = (status: ReturnType<typeof eq>) =>
    exists(
      tx
        .select({ id: replyDeliveries.id })
        .from(replyDeliveries)
        .where(and(eq(replyDeliveries.replyMessageId, turns.replyMessageId), status)),
    );
  return and(
    inArray(turns.status, TERMINAL_STATUSES),
    or(lt(turns.createdAt, cutoffs.createdBefore), eq(turns.failureKind, "abandoned")),
    not(delivery(eq(replyDeliveries.status, "owed"))),
    or(
      notExists(objectCalls(tx)),
      notExists(
        tx
          .select({ id: turnToolResults.id })
          .from(turnToolResults)
          .where(
            and(
              eq(turnToolResults.turnId, turns.id),
              gte(turnToolResults.createdAt, cutoffs.toolRowsBefore),
            ),
          ),
      ),
    ),
    or(
      exists(
        tx.select({ id: turnInputs.id }).from(turnInputs).where(eq(turnInputs.turnId, turns.id)),
      ),
      // A tool result has its iteration, so iterations stand for both.
      exists(
        tx
          .select({ id: turnIterations.id })
          .from(turnIterations)
          .where(eq(turnIterations.turnId, turns.id)),
      ),
      delivery(ne(replyDeliveries.status, "owed")),
    ),
  );
}

/** The outer turn's calls of a tool that writes objects. */
function objectCalls(tx: Transaction) {
  return tx
    .select({ id: turnToolResults.id })
    .from(turnToolResults)
    .where(
      and(
        eq(turnToolResults.turnId, turns.id),
        inArray(turnToolResults.toolName, [...GENERATED_OBJECT_TOOLS]),
      ),
    );
}

export class DrizzleTurnRetentionStore implements TurnRetentionStore {
  async listSweepableTurns(
    tx: Transaction,
    args: SweepCutoffs & { afterId: string | null; limit: number },
  ): Promise<ReadonlyArray<SweepableTurn>> {
    const found = await tx
      .select({ id: turns.id })
      .from(turns)
      .where(
        and(sweepable(tx, args), args.afterId === null ? undefined : gt(turns.id, args.afterId)),
      )
      .orderBy(asc(turns.id))
      .limit(args.limit);
    if (found.length === 0) return [];
    const holders = await tx
      .select({ id: turns.id })
      .from(turns)
      .where(
        and(
          inArray(
            turns.id,
            found.map((turn) => turn.id),
          ),
          exists(objectCalls(tx)),
        ),
      );
    const mayHold = new Set(holders.map((turn) => turn.id));
    return found.map(({ id }) => ({ turnId: id, mayHoldObjects: mayHold.has(id) }));
  }

  async readSettledToolCalls(
    tx: Transaction,
    args: SweepCutoffs & { turnId: string },
  ): Promise<SettledToolCallsRead> {
    const rows = await tx
      .select({
        iteration: turnToolResults.iteration,
        position: turnToolResults.position,
        lease: turnToolResults.lease,
        status: turnToolResults.status,
        outcome: turnToolResults.outcome,
      })
      .from(turns)
      .innerJoin(turnToolResults, eq(turnToolResults.turnId, turns.id))
      .where(and(eq(turns.id, args.turnId), sweepable(tx, args), exists(objectCalls(tx))));
    if (rows.length === 0) return { kind: "gone" };
    return {
      kind: "present",
      settled: rows
        .filter((row) => row.status === "settled")
        .map(({ iteration, position, lease, outcome }) => ({
          iteration,
          position,
          lease,
          text: match(outcome)
            .with({ kind: P.union("ok", "synthetic") }, ({ content }) => content)
            .with({ kind: P.union("rejected", "error") }, ({ message }) => message)
            .with({ kind: "unknown" }, null, () => null)
            .exhaustive(),
        })),
    };
  }

  async sweepTerminalTurns(
    tx: Transaction,
    args: SweepCutoffs & { turnIds: ReadonlyArray<string> },
  ): Promise<TerminalTurnSweep> {
    if (args.turnIds.length === 0) return { turns: 0, deliveries: 0 };
    const swept = await tx
      .select({ id: turns.id, replyMessageId: turns.replyMessageId })
      .from(turns)
      .where(and(inArray(turns.id, [...args.turnIds]), sweepable(tx, args)))
      .orderBy(asc(turns.id))
      .for("share");
    if (swept.length === 0) {
      return { turns: 0, deliveries: 0 };
    }
    const turnIds = swept.map((t) => t.id);
    const replyIds = swept.map((t) => t.replyMessageId).filter((id) => id !== null);

    // Lock order: the turns above, then their iterations, then the tool results.
    await tx
      .select({ id: turnIterations.id })
      .from(turnIterations)
      .where(inArray(turnIterations.turnId, turnIds))
      .for("update");
    await tx.delete(turnToolResults).where(inArray(turnToolResults.turnId, turnIds));
    await tx.delete(turnIterations).where(inArray(turnIterations.turnId, turnIds));
    await tx.delete(turnInputs).where(inArray(turnInputs.turnId, turnIds));
    const deliveries =
      replyIds.length === 0
        ? []
        : await tx
            .delete(replyDeliveries)
            .where(
              and(
                inArray(replyDeliveries.replyMessageId, replyIds),
                ne(replyDeliveries.status, "owed"),
              ),
            )
            .returning({ id: replyDeliveries.id });
    return { turns: swept.length, deliveries: deliveries.length };
  }

  async listAgedDeliveries(
    tx: Transaction,
    args: { createdBefore: Date; afterId: string | null; limit: number },
  ): Promise<ReadonlyArray<AgedDeliveryRow>> {
    return tx
      .select({
        deliveryId: replyDeliveries.id,
        ownerWorkflowId: replyDeliveries.ownerWorkflowId,
      })
      .from(replyDeliveries)
      .where(
        and(
          lt(replyDeliveries.createdAt, args.createdBefore),
          args.afterId === null ? undefined : gt(replyDeliveries.id, args.afterId),
        ),
      )
      .orderBy(asc(replyDeliveries.id))
      .limit(args.limit);
  }

  async deleteAgedDeliveries(
    tx: Transaction,
    args: { deliveryIds: ReadonlyArray<string>; createdBefore: Date },
  ): Promise<{ deleted: number; owed: number }> {
    if (args.deliveryIds.length === 0) return { deleted: 0, owed: 0 };
    const deleted = await tx
      .delete(replyDeliveries)
      .where(
        and(
          inArray(replyDeliveries.id, [...args.deliveryIds]),
          lt(replyDeliveries.createdAt, args.createdBefore),
        ),
      )
      .returning({ status: replyDeliveries.status });
    return {
      deleted: deleted.length,
      owed: deleted.filter((row) => row.status === "owed").length,
    };
  }
}
