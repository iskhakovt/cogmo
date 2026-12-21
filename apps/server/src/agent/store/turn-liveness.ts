import { and, asc, eq, gt, inArray, notExists, sql } from "drizzle-orm";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { cooldownEndsAt, isInCooldown } from "../cooldown.js";
import { conversations, orchestrationCutovers, turns } from "./schema.js";
import { HELD } from "./turns.js";

/**
 * The oldest turn of a held status, aged on the database's clock: an open
 * turn from its latest resume, or its claim before any; a paused one from
 * its claim.
 */
export interface HeldTurnAge {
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
  openTurn: HeldTurnAge | null;
  pausedTurn: HeldTurnAge | null;
  waiting: WaitingInboundAge | null;
}

export interface TurnLivenessStore {
  /**
   * The oldest `open` turn, the oldest `paused` turn, and the `pending`
   * inbound created after the `inngest_to_temporal` cutover that has waited
   * longest in a conversation with no held turn (`open` or `paused`) and
   * outside its cooldown. A row's wait counts from the later of its
   * `created_at` and its conversation's cooldown end. Ages are against the
   * transaction's `now()`.
   */
  readTurnLiveness(tx: Transaction): Promise<TurnLiveness>;
}

/** The database's `now()`, the transaction's start, mapped like a timestamp column. */
const dbNow = () => sql<Date>`now()`.mapWith(turns.createdAt);

/** An open turn's start for its age: its latest resume, or its claim before any. */
const runningSince = () =>
  sql<Date>`coalesce(${turns.resumedAt}, ${turns.createdAt})`.mapWith(turns.createdAt);

export class DrizzleTurnLivenessStore implements TurnLivenessStore {
  async readTurnLiveness(tx: Transaction): Promise<TurnLiveness> {
    return {
      openTurn: await this.#oldestHeld(tx, "open"),
      pausedTurn: await this.#oldestHeld(tx, "paused"),
      waiting: await this.#longestWaiting(tx),
    };
  }

  /** The oldest turn of `status` by its age's start, through `uq_turns_open`. */
  async #oldestHeld(tx: Transaction, status: "open" | "paused"): Promise<HeldTurnAge | null> {
    const since = match(status)
      .with("open", () => runningSince())
      .with("paused", () => turns.createdAt)
      .exhaustive();
    const [row] = await tx
      .select({
        turnId: turns.id,
        conversationId: turns.conversationId,
        since,
        now: dbNow(),
      })
      .from(turns)
      .where(eq(turns.status, status))
      .orderBy(asc(since), asc(turns.id))
      .limit(1);
    return row === undefined
      ? null
      : {
          conversationId: row.conversationId,
          turnId: row.turnId,
          ageMs: row.now.getTime() - row.since.getTime(),
        };
  }

  /**
   * Each candidate conversation's oldest post-cutover `pending` row, through
   * `idx_inbound_pending`, waiting from the later of the row and the
   * cooldown's end. A `claimed` row always has its held turn, so `pending` is
   * every waiting row with none. A row deferred to a paused turn is skipped
   * with it: the paused turn's own verdict covers it.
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
                  inArray(turns.status, [...HELD]),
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
    const waits = candidates
      .filter((row) => !isInCooldown(row.cooldownState, row.now))
      .map((row) => {
        const since = Math.max(
          row.createdAt.getTime(),
          row.cooldownState === null ? 0 : cooldownEndsAt(row.cooldownState).getTime(),
        );
        return {
          conversationId: row.conversationId,
          inboundId: row.inboundId,
          ageMs: row.now.getTime() - since,
        };
      });
    return R.firstBy(waits, [(w) => w.ageMs, "desc"]) ?? null;
  }
}
