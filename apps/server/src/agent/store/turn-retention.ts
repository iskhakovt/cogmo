import { and, asc, eq, exists, gt, inArray, lt, ne, notExists, or } from "drizzle-orm";
import type { Transaction } from "../../db/index.js";
import { replyDeliveries } from "../../transport/store/schema.js";
import {
  type TurnStatusValue,
  turnInputs,
  turnIterations,
  turnStatus,
  turns,
  turnToolResults,
} from "./schema.js";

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
   * For up to `limit` terminal turns, oldest first, that still have child
   * rows and were claimed before `createdBefore` or failed `abandoned`: their
   * tool results, iterations and inputs, and their reply's delivery rows past
   * `owed`. A turn whose reply has an `owed` row is left whole: delivering it
   * rebuilds the reply from those rows. The turns are read `FOR SHARE` before
   * any delete.
   */
  sweepTerminalTurns(
    tx: Transaction,
    args: { createdBefore: Date; limit: number },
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

/** Which statuses the sweep reads as terminal; a new status takes a side here. */
const SWEPT: { readonly [S in TurnStatusValue]: boolean } = {
  open: false,
  paused: false,
  completed: true,
  failed: true,
};

const TERMINAL_STATUSES = turnStatus.enumValues.filter((status) => SWEPT[status]);

export class DrizzleTurnRetentionStore implements TurnRetentionStore {
  async sweepTerminalTurns(
    tx: Transaction,
    args: { createdBefore: Date; limit: number },
  ): Promise<TerminalTurnSweep> {
    const swept = await tx
      .select({ id: turns.id, replyMessageId: turns.replyMessageId })
      .from(turns)
      .where(
        and(
          inArray(turns.status, TERMINAL_STATUSES),
          or(lt(turns.createdAt, args.createdBefore), eq(turns.failureKind, "abandoned")),
          notExists(
            tx
              .select({ id: replyDeliveries.id })
              .from(replyDeliveries)
              .where(
                and(
                  eq(replyDeliveries.replyMessageId, turns.replyMessageId),
                  eq(replyDeliveries.status, "owed"),
                ),
              ),
          ),
          or(
            exists(
              tx
                .select({ id: turnInputs.id })
                .from(turnInputs)
                .where(eq(turnInputs.turnId, turns.id)),
            ),
            // A tool result has its iteration, so iterations stand for both.
            exists(
              tx
                .select({ id: turnIterations.id })
                .from(turnIterations)
                .where(eq(turnIterations.turnId, turns.id)),
            ),
            exists(
              tx
                .select({ id: replyDeliveries.id })
                .from(replyDeliveries)
                .where(
                  and(
                    eq(replyDeliveries.replyMessageId, turns.replyMessageId),
                    ne(replyDeliveries.status, "owed"),
                  ),
                ),
            ),
          ),
        ),
      )
      .orderBy(asc(turns.id))
      .limit(args.limit)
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
