import { sql } from "drizzle-orm";
import { check, index, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { pk, ts } from "../../../db/helpers.js";
import { profiles } from "./profiles.js";
import { memoryOrigin } from "./turn-origins.js";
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
 * Memory writes awaiting Observer classification before retention to
 * Hindsight. User-scoped (not conversation-scoped) so /reset doesn't
 * destroy pending rows; drain on any subsequent conversation/idle.
 *
 * `origin` and `profile_class` say whose words the row holds, recorded when
 * it was staged. The drain labels the fact with them, whichever profile it
 * fires under and whatever class the staging profile has by then.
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
    origin: memoryOrigin("origin").notNull(),
    /** The class's name, exactly when `origin` is `class`. */
    profileClass: text("profile_class"),
    content: text("content").notNull(),
    context: text("context"),
    source: pendingMemorySource("source").notNull(),
    skillName: text("skill_name"),
    createdAt: ts(),
  },
  (t) => [
    index("idx_pending_memories_user").on(t.userId, t.createdAt),
    check(
      "chk_pending_memories_origin",
      sql`(${t.origin} = 'class') = (${t.profileClass} IS NOT NULL)`,
    ),
    check(
      "chk_pending_memories_skill_name",
      sql`(${t.source} = 'skill') = (${t.skillName} IS NOT NULL)`,
    ),
  ],
);
