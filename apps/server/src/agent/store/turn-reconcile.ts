import { and, asc, eq, gt, inArray, notExists, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Transaction } from "../../db/index.js";
import { replyDeliveries } from "../../transport/store/schema.js";
import { turns } from "./schema.js";

/** A turn row the reconciler weighs against its owner workflow, the turn's execution key. */
export interface ReconcileTurnRow {
  turnId: string;
  conversationId: string;
  executionKey: string;
  /** The claim's time. */
  createdAt: Date;
}

/** An `owed` delivery row of a completed turn's reply, with the workflow that owes it. */
export interface ReconcileDeliveryRow {
  deliveryId: string;
  conversationId: string;
  turnId: string;
  ownerWorkflowId: string;
  createdAt: Date;
}

/** One page of a scan: rows with an id past `afterId` (null from the start), at most `limit`. */
export interface ReconcilePage {
  afterId: string | null;
  limit: number;
}

/**
 * The re-drive's guarded write. `redriven`: the turn owed its wake and now
 * reads `redriven`. `stale`: it no longer owes it, or its conversation holds a
 * turn. `not_found`: no turn has the id.
 */
export type RedriveSettlementTransition =
  { kind: "redriven" } | { kind: "stale" } | { kind: "not_found" };

/**
 * The value the re-drive writes. `turn_settlement_wake` gains `redriven` with
 * the step-5 migration; until then the value is spelled here alone, so the
 * write is one line to change to the typed `"redriven"`.
 */
const REDRIVEN = sql`'redriven'`;

/**
 * The reconciler's reads and its one write on `turns` (design/turn-workflow.md
 * → Stranded work and the reconciler). Each scan is ordered by id (UUIDv7,
 * so claim order for a turn, insert order for a delivery) and paged on it.
 */
export interface TurnReconcileStore {
  /** Turns holding their conversation (`open`). */
  listHeldTurns(tx: Transaction, page: ReconcilePage): Promise<ReadonlyArray<ReconcileTurnRow>>;

  /**
   * Terminal turns whose settlement wake is `owed`, in a conversation that
   * holds no turn: a held turn's lane queues the wake behind it.
   */
  listOwedSettlementTurns(
    tx: Transaction,
    page: ReconcilePage,
  ): Promise<ReadonlyArray<ReconcileTurnRow>>;

  /**
   * `owed` delivery rows of a completed turn's reply created after
   * `createdAfter`. A row whose reply is no turn's is not read.
   */
  listOwedTurnDeliveries(
    tx: Transaction,
    page: ReconcilePage & { createdAfter: Date },
  ): Promise<ReadonlyArray<ReconcileDeliveryRow>>;

  /**
   * `settlement_wake` `owed` → `redriven`, `WHERE id AND settlement_wake =
   * 'owed'` and no turn holding the conversation. The status is untouched.
   */
  redriveSettlementWake(tx: Transaction, turnId: string): Promise<RedriveSettlementTransition>;
}

const TURN_ROW = {
  turnId: turns.id,
  conversationId: turns.conversationId,
  executionKey: turns.executionKey,
  createdAt: turns.createdAt,
};

const held = alias(turns, "held");

/** No turn holds the conversation of the `turns` row in scope. */
function noHeldTurn(tx: Transaction): SQL {
  return notExists(
    tx
      .select({ id: held.id })
      .from(held)
      .where(and(eq(held.conversationId, turns.conversationId), eq(held.status, "open"))),
  );
}

/** Past the page's cursor, when it has one. */
function pastCursor(column: typeof turns.id | typeof replyDeliveries.id, afterId: string | null) {
  return afterId === null ? undefined : gt(column, afterId);
}

export class DrizzleTurnReconcileStore implements TurnReconcileStore {
  async listHeldTurns(
    tx: Transaction,
    page: ReconcilePage,
  ): Promise<ReadonlyArray<ReconcileTurnRow>> {
    return tx
      .select(TURN_ROW)
      .from(turns)
      .where(and(eq(turns.status, "open"), pastCursor(turns.id, page.afterId)))
      .orderBy(asc(turns.id))
      .limit(page.limit);
  }

  async listOwedSettlementTurns(
    tx: Transaction,
    page: ReconcilePage,
  ): Promise<ReadonlyArray<ReconcileTurnRow>> {
    return tx
      .select(TURN_ROW)
      .from(turns)
      .where(
        and(
          eq(turns.settlementWake, "owed"),
          inArray(turns.status, ["completed", "failed"]),
          noHeldTurn(tx),
          pastCursor(turns.id, page.afterId),
        ),
      )
      .orderBy(asc(turns.id))
      .limit(page.limit);
  }

  async listOwedTurnDeliveries(
    tx: Transaction,
    page: ReconcilePage & { createdAfter: Date },
  ): Promise<ReadonlyArray<ReconcileDeliveryRow>> {
    return tx
      .select({
        deliveryId: replyDeliveries.id,
        conversationId: turns.conversationId,
        turnId: turns.id,
        ownerWorkflowId: replyDeliveries.ownerWorkflowId,
        createdAt: replyDeliveries.createdAt,
      })
      .from(replyDeliveries)
      .innerJoin(turns, eq(turns.replyMessageId, replyDeliveries.replyMessageId))
      .where(
        and(
          eq(replyDeliveries.status, "owed"),
          gt(replyDeliveries.createdAt, page.createdAfter),
          pastCursor(replyDeliveries.id, page.afterId),
        ),
      )
      .orderBy(asc(replyDeliveries.id))
      .limit(page.limit);
  }

  async redriveSettlementWake(
    tx: Transaction,
    turnId: string,
  ): Promise<RedriveSettlementTransition> {
    const [row] = await tx
      .update(turns)
      .set({ settlementWake: REDRIVEN })
      .where(and(eq(turns.id, turnId), eq(turns.settlementWake, "owed"), noHeldTurn(tx)))
      .returning({ id: turns.id });
    if (row !== undefined) return { kind: "redriven" };
    const [found] = await tx.select({ id: turns.id }).from(turns).where(eq(turns.id, turnId));
    return found === undefined ? { kind: "not_found" } : { kind: "stale" };
  }
}
