import { and, asc, desc, eq, gt, notExists, sql } from "drizzle-orm";
import * as R from "remeda";
import type { Transaction } from "../../db/index.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { cooldownEndsAt, isInCooldown } from "../cooldown.js";
import { conversations, messages, orchestrationCutovers, turns } from "./schema.js";

/** The oldest open turn, aged on the database's clock. */
export interface OpenTurnAge {
  conversationId: string;
  turnId: string;
  ageMs: number;
}

/** The longest-waiting unwoken inbound row, aged on the database's clock. */
export interface WaitingInboundAge {
  conversationId: string;
  inboundId: string;
  ageMs: number;
}

/** What the open-turn check reads (design/liveness.md → Open turns). */
export interface TurnLiveness {
  openTurn: OpenTurnAge | null;
  waiting: WaitingInboundAge | null;
}

export interface TurnLivenessStore {
  /**
   * The oldest `open` turn, and the `pending` inbound created after the
   * `inngest_to_temporal` cutover that has waited longest in a conversation
   * with no open turn and outside its cooldown. A row's wait counts from the
   * latest of its `created_at`, its conversation's cooldown end and its
   * conversation's newest assistant row. Ages are against the transaction's
   * `now()`.
   */
  readTurnLiveness(tx: Transaction): Promise<TurnLiveness>;
}

/** The database's `now()`, the transaction's start, mapped like a timestamp column. */
const dbNow = () => sql<Date>`now()`.mapWith(turns.createdAt);

export class DrizzleTurnLivenessStore implements TurnLivenessStore {
  async readTurnLiveness(tx: Transaction): Promise<TurnLiveness> {
    const [open] = await tx
      .select({
        turnId: turns.id,
        conversationId: turns.conversationId,
        createdAt: turns.createdAt,
        now: dbNow(),
      })
      .from(turns)
      .where(eq(turns.status, "open"))
      .orderBy(asc(turns.createdAt), asc(turns.id))
      .limit(1);
    const openTurn =
      open === undefined
        ? null
        : {
            conversationId: open.conversationId,
            turnId: open.turnId,
            ageMs: open.now.getTime() - open.createdAt.getTime(),
          };
    return { openTurn, waiting: await this.#longestWaiting(tx) };
  }

  /**
   * Each candidate conversation's oldest post-cutover `pending` row, through
   * `idx_inbound_pending`; then its wait from the later of the row, the
   * cooldown's end and the newest assistant row. A `claimed` row always has
   * its open turn, so `pending` is every waiting row with none.
   */
  async #longestWaiting(tx: Transaction): Promise<WaitingInboundAge | null> {
    const candidates = await tx
      .selectDistinctOn([inboundMessages.conversationId], {
        conversationId: inboundMessages.conversationId,
        inboundId: inboundMessages.id,
        createdAt: inboundMessages.createdAt,
        cooldownState: conversations.cooldownState,
        now: dbNow(),
      })
      .from(inboundMessages)
      .innerJoin(conversations, eq(conversations.id, inboundMessages.conversationId))
      .innerJoin(orchestrationCutovers, eq(orchestrationCutovers.kind, "inngest_to_temporal"))
      .where(
        and(
          eq(inboundMessages.batchStatus, "pending"),
          gt(inboundMessages.createdAt, orchestrationCutovers.createdAt),
          notExists(
            tx
              .select({ id: turns.id })
              .from(turns)
              .where(
                and(
                  eq(turns.conversationId, inboundMessages.conversationId),
                  eq(turns.status, "open"),
                ),
              ),
          ),
        ),
      )
      .orderBy(
        asc(inboundMessages.conversationId),
        asc(inboundMessages.createdAt),
        asc(inboundMessages.id),
      );
    const waits: Array<WaitingInboundAge> = [];
    for (const row of candidates) {
      if (isInCooldown(row.cooldownState, row.now)) continue;
      const [lastReply] = await tx
        .select({ createdAt: messages.createdAt })
        .from(messages)
        .where(and(eq(messages.conversationId, row.conversationId), eq(messages.role, "assistant")))
        .orderBy(desc(messages.id))
        .limit(1);
      const since = Math.max(
        row.createdAt.getTime(),
        row.cooldownState === null ? 0 : cooldownEndsAt(row.cooldownState).getTime(),
        lastReply?.createdAt.getTime() ?? 0,
      );
      waits.push({
        conversationId: row.conversationId,
        inboundId: row.inboundId,
        ageMs: row.now.getTime() - since,
      });
    }
    return R.firstBy(waits, [(w) => w.ageMs, "desc"]) ?? null;
  }
}
