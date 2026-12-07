import { sql } from "drizzle-orm";
import { check, index, jsonb, pgEnum, pgTable, text } from "drizzle-orm/pg-core";
import { pk, ts } from "../../db/helpers.js";

/** Where an owed event is: waiting for the relay, or refused and waiting for an operator. */
export const owedEventStatus = pgEnum("owed_event_status", ["pending", "refused"]);

/**
 * Why the relay refused an owed event: the dispatcher's check or the publisher
 * refused it on its contract (`invalid_event`), or the running build's
 * `OwedEventSchema` can't parse the row (`unparseable`).
 */
export const owedEventRefusal = pgEnum("owed_event_refusal", ["invalid_event", "unparseable"]);

/**
 * Events recorded in the transaction that commits their effect and relayed
 * to the publisher after it (design/owed-events.md → Unit and table). A row
 * is deleted once the publisher accepts its event, so the table holds only
 * what is owed or refused. Written inside other modules' transactions through
 * `OwedEventStore`.
 */
export const owedEvents = pgTable(
  "owed_events",
  {
    id: pk(),
    createdAt: ts(),
    // The event's id, derived from the rows the owing transaction wrote.
    eventId: text("event_id").notNull().unique(),
    // `OwedEventSchema`: plain JSONB, parsed by the store, so one row a build
    // can't parse is refused instead of failing every read.
    event: jsonb("event").notNull(),
    status: owedEventStatus("status").notNull(),
    // Set exactly while `refused` (chk_owed_events_refusal).
    refusalReason: owedEventRefusal("refusal_reason"),
    // What the check, the parse or the publisher said; set exactly while `refused`.
    refusalIssues: text("refusal_issues"),
  },
  (t) => [
    index("owed_events_pending_idx").on(t.id).where(sql`status = 'pending'`),
    check("chk_owed_events_event_id", sql`${t.eventId} <> ''`),
    check(
      "chk_owed_events_refusal",
      sql`(${t.status} = 'refused') = (${t.refusalReason} IS NOT NULL AND ${t.refusalIssues} IS NOT NULL) AND (${t.status} = 'pending') = (${t.refusalReason} IS NULL AND ${t.refusalIssues} IS NULL)`,
    ),
  ],
);
