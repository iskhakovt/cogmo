import { sql } from "drizzle-orm";
import { check, index, pgEnum, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { pk, ts } from "../../../db/helpers.js";
import { conversations } from "./conversations.js";
import { profiles } from "./profiles.js";
import { messages } from "./transcript.js";

/** What a notice is about (design/transport/notices.md). */
export const noticeKind = pgEnum("notice_kind", [
  "skill_result",
  "coding_failure",
  "skill_rejection",
  "approvals_withdrawn",
  "pipeline_run",
  "pipeline_gate",
  "turn",
]);

export const noticeStatus = pgEnum("notice_status", [
  "sending",
  "sent",
  "failed",
  "skipped",
  // For the agent alone: recorded with its conversation, never posted.
  "unposted",
]);

export const noticeReason = pgEnum("notice_reason", [
  // `skipped`: never placed in a conversation.
  "no_reachable_channel",
  "not_placed",
  // `failed`: placed, and the user may not have it.
  "no_open_chat",
  "post_failed",
  "outcome_lost",
]);

/**
 * A text Cogmo itself puts into a chat (`transport/send-notice.ts`). It is
 * committed as `sending` before it is sent.
 */
export const notices = pgTable(
  "notices",
  {
    id: pk(),
    kind: noticeKind("kind").notNull(),
    /** What it is the one notice of, as `skill-result:<run id>`: a second send finds the first's row. */
    key: text("key").notNull().unique("uq_notices_key"),
    status: noticeStatus("status").notNull(),
    /** Set iff `failed` or `skipped` (`chk_notices_reason`). */
    reason: noticeReason("reason"),
    /** Null iff `skipped`, as `text` is (`chk_notices_placed`). */
    conversationId: uuid("conversation_id").references(() => conversations.id),
    /** What was sent, or an `unposted` one tells the agent, without the channel's heading. */
    text: text("text"),
    /** The name the agent is told it is about, a skill's or a coding task's. Null where no agent is told, or on a `skipped` one. */
    subject: text("subject"),
    /** The profile it was made for, null where `subject` is. */
    profileId: uuid("profile_id").references(() => profiles.id),
    /**
     * Whose words `text` holds, as in `messages.origin`: a coding task's as it
     * was delegated, else the class `profile_id` had as this was written. NULL: unknown.
     */
    origin: text("origin"),
    /** The user row whose turn context told the agent of it; null until one has. */
    shownMessageId: uuid("shown_message_id").references(() => messages.id),
    createdAt: ts(),
  },
  (t) => [
    index("idx_notices_conversation_id").on(t.conversationId),
    check(
      "chk_notices_reason",
      sql`CASE ${t.status} WHEN 'skipped' THEN (${t.reason} IN ('no_reachable_channel', 'not_placed')) IS TRUE WHEN 'failed' THEN (${t.reason} IN ('no_open_chat', 'post_failed', 'outcome_lost')) IS TRUE ELSE ${t.reason} IS NULL END`,
    ),
    check(
      "chk_notices_placed",
      sql`(${t.status} = 'skipped') = (${t.conversationId} IS NULL) AND (${t.status} = 'skipped') = (${t.text} IS NULL)`,
    ),
    // Every turn that reads a placed result needs both.
    check(
      "chk_notices_about",
      sql`(${t.subject} IS NULL) = (${t.profileId} IS NULL) AND (${t.status} <> 'skipped' OR ${t.subject} IS NULL) AND (${t.kind} <> 'skill_result' OR ${t.status} = 'skipped' OR ${t.subject} IS NOT NULL)`,
    ),
    check(
      "chk_notices_shown",
      sql`${t.shownMessageId} IS NULL OR ${t.status} NOT IN ('sending', 'skipped')`,
    ),
  ],
);
