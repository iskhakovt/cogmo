import { and, eq, like, notExists, sql } from "drizzle-orm";
import type { Transaction } from "../../db/index.js";
import { channelSessions, channels } from "./schema.js";

/**
 * A `channel_sessions` filter that leaves out a Telegram group's sessions,
 * whatever their status: the bot serves private chats only
 * (design/transport/telegram.md → Decisions), yet a session at a group can be
 * on record, on a conversation marked private. Telegram gives a group a
 * negative chat id.
 */
export function notAtTelegramGroup(tx: Transaction) {
  return notExists(
    tx
      .select({ x: sql<number>`1` })
      .from(channels)
      .where(
        and(
          eq(channels.id, channelSessions.channelId),
          eq(channels.type, "telegram"),
          like(channelSessions.platformAddress, "-%"),
        ),
      ),
  );
}
