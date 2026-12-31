import { sql } from "drizzle-orm";
import { check, pgEnum, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { pk, ts } from "../../../db/helpers.js";
import { conversations } from "./conversations.js";

/**
 * Who words or a memory come from: a profile of a class, one without a class,
 * or nobody recorded says (`MemoryOrigin`, `memory-tags.ts`).
 */
export const memoryOrigin = pgEnum("memory_origin", ["class", "unclassed", "unknown"]);

/**
 * The origin of each turn, as its profile was when the turn was prepared:
 * what the Observer and the turn's own staged memories label a fact with,
 * whatever class the profile has by then (design/memory.md → Whose words a turn
 * holds). Append-only. A cursor may have several rows, as when a pipeline stage
 * restarts under another class: its words then have no one origin.
 */
export const turnOrigins = pgTable(
  "turn_origins",
  {
    id: pk(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id),
    /** The turn's cursor, `messages.last_inbound_message_id`. Not an FK. */
    turnCursor: uuid("turn_cursor").notNull(),
    origin: memoryOrigin("origin").notNull(),
    /** The class's name, exactly when `origin` is `class`. */
    profileClass: text("profile_class"),
    createdAt: ts(),
  },
  (t) => [
    unique("turn_origins_turn_unique")
      .on(t.conversationId, t.turnCursor, t.origin, t.profileClass)
      .nullsNotDistinct(),
    check("chk_turn_origins_class", sql`(${t.origin} = 'class') = (${t.profileClass} IS NOT NULL)`),
  ],
);
