import { sql } from "drizzle-orm";
import { check, index, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { pk, ts } from "../../../db/helpers.js";
import { profiles } from "./profiles.js";
import { users } from "./users.js";

/**
 * Who staged a `pending_memories` row: the agent's `memory_retain`
 * (`live_retain`) or a skill's `ctx.memory.remember` (`skill`);
 * `migration` marks historical rows only. The drain copies it into
 * Hindsight's `metadata.source`.
 */
export const pendingMemorySource = pgEnum("pending_memory_source", [
  "live_retain",
  "migration",
  "skill",
]);

/**
 * The Observer's inbox: memory writes awaiting its classification before
 * retention to Hindsight. Others only stage rows; the Observer
 * takes them out. User-scoped (not conversation-scoped) so /reset doesn't
 * destroy pending rows; drain on any subsequent conversation/idle.
 *
 * `origin` is the origin tag of the turn or run that staged the row
 * (`originTag`), which the drain labels the fact with, whichever profile it
 * fires under. NULL is unknown: no profile reads the fact the row drains to.
 *
 * `profile_id` is the profile that staged the row, whose memory rules the
 * drain applies. Null for a `migration` row, which has none, and once the
 * profile is deleted: the user's pending writes outlive it.
 *
 * `skill_name` names the skill that staged a `skill` row, and is null on
 * every other source; the drain writes it to Hindsight's `metadata.skill`.
 * A snapshot, not a FK: the row outlives the skill.
 */
export const pendingMemories = pgTable(
  "pending_memories",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    profileId: uuid("profile_id").references(() => profiles.id, { onDelete: "set null" }),
    origin: text("origin"),
    content: text("content").notNull(),
    context: text("context"),
    source: pendingMemorySource("source").notNull(),
    skillName: text("skill_name"),
    createdAt: ts(),
  },
  (t) => [
    index("idx_pending_memories_user").on(t.userId, t.createdAt),
    check(
      "chk_pending_memories_skill_name",
      sql`(${t.source} = 'skill') = (${t.skillName} IS NOT NULL)`,
    ),
  ],
);
