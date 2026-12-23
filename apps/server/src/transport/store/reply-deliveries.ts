import { and, asc, eq } from "drizzle-orm";
import { match, P } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import {
  type ReplyDeliveryPart,
  type ReplyDeliveryReason,
  type ReplyDeliveryStatus,
  replyDeliveries,
} from "./schema.js";

/** A delivery row as its readers see it. */
export interface ReplyDeliveryRow {
  id: string;
  replyMessageId: string;
  ownerWorkflowId: string;
  sessionId: string;
  part: ReplyDeliveryPart;
  status: ReplyDeliveryStatus;
  reason: ReplyDeliveryReason | null;
}

/** A row as the reply's persist records it: owed, carried by the stream, or with nothing to send. */
export type NewReplyDelivery = { sessionId: string; part: ReplyDeliveryPart } & (
  | { status: "owed" }
  | { status: "streamed" }
  | { status: "skipped"; reason: "no_text" }
);

/** Where a send settles an `owed` row. */
export type ReplyDeliverySettlement =
  | { status: "delivered" }
  | { status: "skipped"; reason: "refused" | "no_text" }
  | { status: "failed"; reason: "out_of_attempts" };

export type SettleReplyDeliveryOutcome =
  { kind: "transitioned" } | { kind: "stale"; status: ReplyDeliveryStatus } | { kind: "not_found" };

/** The `reply_deliveries` rows. See design/turn-workflow.md → `reply_deliveries`. */
export interface ReplyDeliveryStore {
  /**
   * Record a reply's rows, in the transaction that persists the reply. The
   * reply is written once (Complete's guard), so a conflict on
   * `(reply_message_id, session_id, part)` is a bug and raises.
   */
  insertReplyDeliveries(
    tx: Transaction,
    params: {
      replyMessageId: string;
      ownerWorkflowId: string;
      deliveries: ReadonlyArray<NewReplyDelivery>;
    },
  ): Promise<void>;

  /**
   * A reply's `owed` rows: every `text` row before any `voice` row (the enum's
   * order), so one session's voice retries delay no session's text; oldest
   * first within a part.
   */
  listOwedReplyDeliveries(
    tx: Transaction,
    replyMessageId: string,
  ): Promise<ReadonlyArray<ReplyDeliveryRow>>;

  getReplyDelivery(tx: Transaction, id: string): Promise<ReplyDeliveryRow | undefined>;

  /** `owed` → the settlement, `WHERE status = 'owed'`; `stale` carries the status found. */
  settleReplyDelivery(
    tx: Transaction,
    id: string,
    to: ReplyDeliverySettlement,
  ): Promise<SettleReplyDeliveryOutcome>;
}

const ROW = {
  id: replyDeliveries.id,
  replyMessageId: replyDeliveries.replyMessageId,
  ownerWorkflowId: replyDeliveries.ownerWorkflowId,
  sessionId: replyDeliveries.sessionId,
  part: replyDeliveries.part,
  status: replyDeliveries.status,
  reason: replyDeliveries.reason,
};

export class DrizzleReplyDeliveryStore implements ReplyDeliveryStore {
  async insertReplyDeliveries(
    tx: Transaction,
    params: {
      replyMessageId: string;
      ownerWorkflowId: string;
      deliveries: ReadonlyArray<NewReplyDelivery>;
    },
  ): Promise<void> {
    if (params.deliveries.length === 0) return;
    await tx.insert(replyDeliveries).values(
      params.deliveries.map((delivery) => ({
        replyMessageId: params.replyMessageId,
        ownerWorkflowId: params.ownerWorkflowId,
        sessionId: delivery.sessionId,
        part: delivery.part,
        status: delivery.status,
        reason: match(delivery)
          .with({ status: P.union("owed", "streamed") }, () => null)
          .with({ status: "skipped" }, ({ reason }) => reason)
          .exhaustive(),
      })),
    );
  }

  async listOwedReplyDeliveries(
    tx: Transaction,
    replyMessageId: string,
  ): Promise<ReadonlyArray<ReplyDeliveryRow>> {
    return tx
      .select(ROW)
      .from(replyDeliveries)
      .where(
        and(eq(replyDeliveries.replyMessageId, replyMessageId), eq(replyDeliveries.status, "owed")),
      )
      .orderBy(asc(replyDeliveries.part), asc(replyDeliveries.id));
  }

  async getReplyDelivery(tx: Transaction, id: string): Promise<ReplyDeliveryRow | undefined> {
    const [row] = await tx.select(ROW).from(replyDeliveries).where(eq(replyDeliveries.id, id));
    return row;
  }

  async settleReplyDelivery(
    tx: Transaction,
    id: string,
    to: ReplyDeliverySettlement,
  ): Promise<SettleReplyDeliveryOutcome> {
    const [updated] = await tx
      .update(replyDeliveries)
      .set({
        status: to.status,
        reason: match(to)
          .with({ status: "delivered" }, () => null)
          .with({ status: P.union("skipped", "failed") }, ({ reason }) => reason)
          .exhaustive(),
      })
      .where(and(eq(replyDeliveries.id, id), eq(replyDeliveries.status, "owed")))
      .returning({ id: replyDeliveries.id });
    if (updated !== undefined) return { kind: "transitioned" };
    const [found] = await tx
      .select({ status: replyDeliveries.status })
      .from(replyDeliveries)
      .where(eq(replyDeliveries.id, id));
    return found === undefined ? { kind: "not_found" } : { kind: "stale", status: found.status };
  }
}
