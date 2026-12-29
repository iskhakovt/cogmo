import { and, eq, exists, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { conversations } from "../../agent/store/schema.js";
import type { Transaction } from "../../db/index.js";
import { notAtRevokedClient } from "./direct-clients.js";
import { channelSessions } from "./schema.js";
import { notAtTelegramGroup } from "./telegram-groups.js";

/**
 * A `channel_sessions` filter for the sessions that may still get a reply owed
 * to them: the active ones, and each closed one whose chat only system moves
 * have taken elsewhere since, so that the address's active session continues it
 * (`continues_session_id`). Both must be on private conversations of one owner
 * and profile, and neither muted. A revoked Direct client's never qualify, nor
 * a Telegram group's. The rule is design/transport/sessions.md → Replies follow
 * a move.
 *
 * Every read that decides whether a reply reaches a session goes through it:
 * `getSourceSessions`, `getReplySession` and `findLeftChats`.
 */
export function mayGetOwedReply(tx: Transaction) {
  const current = alias(channelSessions, "current_session");
  const from = alias(conversations, "from_conversation");
  const to = alias(conversations, "to_conversation");
  const movedAlong = exists(
    tx
      .select({ x: sql<number>`1` })
      .from(current)
      .innerJoin(to, eq(to.id, current.conversationId))
      .innerJoin(from, eq(from.id, channelSessions.conversationId))
      .where(
        and(
          eq(current.channelId, channelSessions.channelId),
          eq(current.platformAddress, channelSessions.platformAddress),
          eq(current.status, "active"),
          // The root the closed session continues, or the closed session itself.
          or(
            eq(current.continuesSessionId, channelSessions.continuesSessionId),
            eq(current.continuesSessionId, channelSessions.id),
          ),
          ne(channelSessions.receive, "none"),
          ne(current.receive, "none"),
          eq(from.isPrivate, true),
          eq(to.isPrivate, true),
          eq(from.userId, to.userId),
          eq(from.profileId, to.profileId),
        ),
      ),
  );
  return and(
    or(eq(channelSessions.status, "active"), movedAlong),
    notAtRevokedClient(tx),
    notAtTelegramGroup(tx),
  );
}
