import { and, arrayContains, desc, eq, inArray, like } from "drizzle-orm";
import { match } from "ts-pattern";
import { messages, type TurnFailureKindValue, turns } from "../../agent/store/schema.js";
import type { StoredContent } from "../../agent/stored-content.js";
import type { Transaction } from "../../db/index.js";
import { channelSessions, type InboundBatchStatus, inboundMessages } from "./schema.js";

/** A client's `user` inbound as the status route reads it. */
export interface ClientInbound {
  conversationId: string;
  batchStatus: InboundBatchStatus;
  /** Set exactly while `claimed` or `answered` (chk_inbound_turn). */
  turnId: string | null;
}

/** A turn's status, with its failure kind when `failed`. */
export type HeldTurnStatus =
  | { status: "open" }
  | { status: "paused" }
  | { status: "completed" }
  | { status: "interrupted" }
  | { status: "failed"; failureKind: TurnFailureKindValue };

/** How a turn that answered its rows ended. */
export type TurnAnswer =
  { kind: "completed"; messageId: string; content: StoredContent } | { kind: "interrupted" };

/**
 * The reads behind a Direct client's status route
 * (design/transport/direct-ingress.md → Routes, Status): an inbound by id
 * scoped to the client's sessions, and the turns that held it.
 */
export interface DirectStatusStore {
  /**
   * The `user` inbound `inboundMessageId` when it arrived on one of the
   * client's sessions on `channelId` (`<clientId>/<address>`); undefined for
   * any other row.
   */
  findClientInbound(
    tx: Transaction,
    params: { channelId: string; clientId: string; inboundMessageId: string },
  ): Promise<ClientInbound | undefined>;

  /** The newest of the conversation's turns whose `inbound_ids` hold the row. */
  findNewestTurnHolding(
    tx: Transaction,
    params: { conversationId: string; inboundMessageId: string },
  ): Promise<HeldTurnStatus | undefined>;

  /**
   * What answered an inbound: a `completed` turn's reply row, or that the
   * turn was `interrupted`, whose closing row is no answer; undefined for a
   * turn in any other status.
   */
  findTurnReply(tx: Transaction, turnId: string): Promise<TurnAnswer | undefined>;
}

export class DrizzleDirectStatusStore implements DirectStatusStore {
  async findClientInbound(
    tx: Transaction,
    params: { channelId: string; clientId: string; inboundMessageId: string },
  ): Promise<ClientInbound | undefined> {
    // The client id is a UUID, so the prefix holds no LIKE wildcard.
    const [row] = await tx
      .select({
        conversationId: inboundMessages.conversationId,
        batchStatus: inboundMessages.batchStatus,
        turnId: inboundMessages.turnId,
      })
      .from(inboundMessages)
      .innerJoin(channelSessions, eq(channelSessions.id, inboundMessages.channelSessionId))
      .where(
        and(
          eq(inboundMessages.id, params.inboundMessageId),
          eq(inboundMessages.source, "user"),
          eq(channelSessions.channelId, params.channelId),
          like(channelSessions.platformAddress, `${params.clientId}/%`),
        ),
      );
    return row;
  }

  async findNewestTurnHolding(
    tx: Transaction,
    params: { conversationId: string; inboundMessageId: string },
  ): Promise<HeldTurnStatus | undefined> {
    const [row] = await tx
      .select({ id: turns.id, status: turns.status, failureKind: turns.failureKind })
      .from(turns)
      .where(
        and(
          eq(turns.conversationId, params.conversationId),
          arrayContains(turns.inboundIds, [params.inboundMessageId]),
        ),
      )
      .orderBy(desc(turns.id))
      .limit(1);
    if (row === undefined) return undefined;
    return match(row.status)
      .with("open", (): HeldTurnStatus => ({ status: "open" }))
      .with("paused", (): HeldTurnStatus => ({ status: "paused" }))
      .with("completed", (): HeldTurnStatus => ({ status: "completed" }))
      .with("interrupted", (): HeldTurnStatus => ({ status: "interrupted" }))
      .with("failed", (): HeldTurnStatus => {
        // chk_turns_failure_kind sets it on a failed turn.
        if (row.failureKind === null) throw new Error(`turn ${row.id}: failed with no kind`);
        return { status: "failed", failureKind: row.failureKind };
      })
      .exhaustive();
  }

  async findTurnReply(tx: Transaction, turnId: string): Promise<TurnAnswer | undefined> {
    const [row] = await tx
      .select({ status: turns.status, messageId: messages.id, content: messages.content })
      .from(turns)
      .innerJoin(messages, eq(messages.id, turns.replyMessageId))
      .where(and(eq(turns.id, turnId), inArray(turns.status, ["completed", "interrupted"])));
    if (row === undefined) return undefined;
    return match(row.status)
      .returnType<TurnAnswer | undefined>()
      .with("completed", () => ({
        kind: "completed",
        messageId: row.messageId,
        content: row.content,
      }))
      .with("interrupted", () => ({ kind: "interrupted" }))
      .with("open", "paused", "failed", () => undefined)
      .exhaustive();
  }
}
