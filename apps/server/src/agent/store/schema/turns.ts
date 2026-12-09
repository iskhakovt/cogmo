import { sql } from "drizzle-orm";
import { check, pgEnum, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { pk, ts } from "../../../db/helpers.js";
import { conversations } from "./conversations.js";
import { messages } from "./transcript.js";

/** Where a turn is (design/turn-batching.md → States). `open` holds the conversation. */
export const turnStatus = pgEnum("turn_status", ["open", "completed", "failed"]);
export type TurnStatusValue = (typeof turnStatus.enumValues)[number];

/**
 * Why a turn failed: a reported run (`internal`), an owner that ended with no
 * report (`abandoned`), or an admission replay that found every inbound row
 * deleted with its channel (`rows_deleted`).
 */
export const turnFailureKind = pgEnum("turn_failure_kind", [
  "internal",
  "abandoned",
  "rows_deleted",
]);
export type TurnFailureKindValue = (typeof turnFailureKind.enumValues)[number];

/** The class of every inbound a turn admitted: one per batch. */
export const turnBatchSource = pgEnum("turn_batch_source", ["user", "scheduled"]);
export type TurnBatchSourceValue = (typeof turnBatchSource.enumValues)[number];

/** Whether a settled turn owes the `inbound/ready` that wakes the rows it left, and whether it was spent. */
export const turnSettlementWake = pgEnum("turn_settlement_wake", ["none", "owed", "consumed"]);
export type TurnSettlementWakeValue = (typeof turnSettlementWake.enumValues)[number];

/**
 * One admitted chat turn's execution record (design/turn-batching.md →
 * Schema): its execution key, its status, the inbound ids it admitted
 * (never updated) and the rows it wrote. Each per-state CHECK names its
 * states as a list. Rows are kept: once a batch's inbounds are released, the
 * row is the only record of its membership.
 */
export const turns = pgTable(
  "turns",
  {
    id: pk(),
    // `inngest:<runId>`, or the turn workflow's id.
    executionKey: text("execution_key").notNull().unique("uq_turns_execution_key"),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id),
    status: turnStatus("status").notNull(),
    batchSource: turnBatchSource("batch_source").notNull(),
    // Set exactly in `failed` (chk_turns_failure_kind).
    failureKind: turnFailureKind("failure_kind"),
    // Never updated; never empty (chk_turns_inbound_ids).
    inboundIds: uuid("inbound_ids").array().notNull(),
    // Rows other wakes authorised while the turn was open; may be empty.
    deferredIds: uuid("deferred_ids").array().notNull(),
    settlementWake: turnSettlementWake("settlement_wake").notNull(),
    // Null: the turn probed no elapsed cooldown. Else its `lastErroredAt`.
    probedCooldownEpoch: text("probed_cooldown_epoch"),
    // Null until the turn's user row is written; set in `completed`.
    userMessageId: uuid("user_message_id").references(() => messages.id),
    // Set exactly in `completed` (chk_turns_reply).
    replyMessageId: uuid("reply_message_id").references(() => messages.id),
    createdAt: ts(),
  },
  (t) => [
    // The invariant the conversation write upholds; it decides nothing.
    uniqueIndex("uq_turns_open").on(t.conversationId).where(sql`status = 'open'`),
    check("chk_turns_inbound_ids", sql`cardinality(${t.inboundIds}) > 0`),
    check(
      "chk_turns_failure_kind",
      sql`(${t.status} IN ('failed')) = (${t.failureKind} IS NOT NULL)`,
    ),
    check(
      "chk_turns_reply",
      sql`(${t.status} IN ('completed')) = (${t.replyMessageId} IS NOT NULL)`,
    ),
    check(
      "chk_turns_user_message",
      sql`${t.status} NOT IN ('completed') OR ${t.userMessageId} IS NOT NULL`,
    ),
    check(
      "chk_turns_settlement_wake",
      sql`(${t.settlementWake} <> 'none') = ((${t.status} IN ('completed') AND cardinality(${t.deferredIds}) > 0) OR (${t.status} IN ('failed') AND ${t.failureKind} = 'abandoned'))`,
    ),
  ],
);
