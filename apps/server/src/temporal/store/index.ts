import { and, asc, count, eq, gt, inArray, min, sql } from "drizzle-orm";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { canonicalJsonAsSent } from "../../util/canonical-json.js";
import { type OwedEvent, type OwedEventBody, OwedEventSchema } from "../owed/events.js";
import { type owedEventRefusal, owedEvents } from "./schema.js";

export type OwedEventRefusal = (typeof owedEventRefusal.enumValues)[number];

/** Why a row is refused, as the store records it. */
export interface Refusal {
  reason: OwedEventRefusal;
  issues: string;
}

/** A pending owed event the running build can parse. */
export interface OwedRow {
  id: string;
  eventId: string;
  event: OwedEventBody;
}

export type RecordOutcome =
  /** Pending: inserted, or recorded before with the same payload. */
  | { kind: "owed"; row: OwedRow }
  /** Recorded before and refused, waiting for an operator; the record leaves it as it is. */
  | { kind: "refused"; eventId: string; reason: OwedEventRefusal };

/** The refused outcomes of a `record`, for the owing use case to log once its transaction commits. */
export function refusedOf(
  outcomes: ReadonlyArray<RecordOutcome>,
): Array<{ eventId: string; reason: OwedEventRefusal }> {
  return outcomes.flatMap((outcome) =>
    match(outcome)
      .with({ kind: "owed" }, () => [])
      .with({ kind: "refused" }, ({ eventId, reason }) => [{ eventId, reason }])
      .exhaustive(),
  );
}

export type DueRow =
  | { kind: "parsed"; row: OwedRow }
  | { kind: "unparseable"; id: string; eventId: string; issues: string };

export interface OwedEventStore {
  /**
   * Record events inside the owing transaction, one outcome per distinct
   * event id in input order. Throws on a payload its schema rejects and on an
   * id already recorded with another payload: both are bugs in the emitter.
   */
  record(tx: Transaction, events: ReadonlyArray<OwedEvent>): Promise<ReadonlyArray<RecordOutcome>>;
  /** Up to `limit` pending rows with an id past `afterId`, oldest id first. */
  listDue(
    tx: Transaction,
    args: { afterId: string | null; limit: number },
  ): Promise<ReadonlyArray<DueRow>>;
  /** Delete the rows still pending among `ids`; returns how many it deleted. */
  settle(tx: Transaction, ids: ReadonlyArray<string>): Promise<number>;
  /** Move a pending row to `refused`; `stale` when it is no longer pending. */
  refuse(
    tx: Transaction,
    id: string,
    refusal: Refusal,
  ): Promise<{ kind: "refused" } | { kind: "stale" }>;
  /** When the oldest pending row was recorded, and how many rows are refused. */
  backlog(tx: Transaction): Promise<{ oldestPendingAt: Date | null; refused: number }>;
}

function issuesOf(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }) {
  return error.issues
    .map(({ path, message }) => (path.length === 0 ? message : `${path.join(".")}: ${message}`))
    .join("; ");
}

export class DrizzleOwedEventStore implements OwedEventStore {
  async record(
    tx: Transaction,
    events: ReadonlyArray<OwedEvent>,
  ): Promise<ReadonlyArray<RecordOutcome>> {
    const recorded = R.uniqueBy(
      events.map((event) => ({
        eventId: event.id,
        body: OwedEventSchema.parse({ name: event.name, data: event.data }),
      })),
      ({ eventId, body }) => `${eventId}\u0000${canonicalJsonAsSent(body)}`,
    );
    const ids = recorded.map(({ eventId }) => eventId);
    if (new Set(ids).size !== ids.length) {
      throw new Error(`owed events: one id recorded with two payloads in one batch`);
    }
    if (recorded.length === 0) return [];

    // Keyed insert: see `.agents/rules/inngest.md`.
    const rows = await tx
      .insert(owedEvents)
      .values(
        recorded.map(({ eventId, body }) => ({ eventId, event: body, status: "pending" as const })),
      )
      .onConflictDoUpdate({ target: owedEvents.eventId, set: { eventId: sql`excluded.event_id` } })
      .returning({
        id: owedEvents.id,
        eventId: owedEvents.eventId,
        event: owedEvents.event,
        status: owedEvents.status,
        refusalReason: owedEvents.refusalReason,
        inserted: sql<boolean>`(xmax = 0)`,
      });
    const byEventId = new Map(rows.map((row) => [row.eventId, row]));

    return recorded.map(({ eventId, body }): RecordOutcome => {
      const row = byEventId.get(eventId);
      if (row === undefined) throw new Error(`owed events: no row returned for ${eventId}`);
      if (!row.inserted && canonicalJsonAsSent(row.event) !== canonicalJsonAsSent(body)) {
        throw new Error(`owed events: ${eventId} is already recorded with another payload`);
      }
      return match(row)
        .with(
          { status: "pending" },
          ({ id }): RecordOutcome => ({ kind: "owed", row: { id, eventId, event: body } }),
        )
        .with({ status: "refused" }, ({ refusalReason }): RecordOutcome => {
          // chk_owed_events_refusal sets the reason on every refused row.
          if (refusalReason === null) throw new Error(`owed events: ${eventId} has no reason`);
          return { kind: "refused", eventId, reason: refusalReason };
        })
        .exhaustive();
    });
  }

  async listDue(
    tx: Transaction,
    args: { afterId: string | null; limit: number },
  ): Promise<ReadonlyArray<DueRow>> {
    const rows = await tx
      .select({
        id: owedEvents.id,
        eventId: owedEvents.eventId,
        event: owedEvents.event,
      })
      .from(owedEvents)
      .where(
        and(
          eq(owedEvents.status, "pending"),
          args.afterId === null ? undefined : gt(owedEvents.id, args.afterId),
        ),
      )
      .orderBy(asc(owedEvents.id))
      .limit(args.limit);
    return rows.map(({ id, eventId, event }): DueRow => {
      const parsed = OwedEventSchema.safeParse(event);
      return parsed.success
        ? { kind: "parsed", row: { id, eventId, event: parsed.data } }
        : { kind: "unparseable", id, eventId, issues: issuesOf(parsed.error) };
    });
  }

  async settle(tx: Transaction, ids: ReadonlyArray<string>): Promise<number> {
    if (ids.length === 0) return 0;
    const deleted = await tx
      .delete(owedEvents)
      .where(and(inArray(owedEvents.id, [...ids]), eq(owedEvents.status, "pending")))
      .returning({ id: owedEvents.id });
    return deleted.length;
  }

  async refuse(
    tx: Transaction,
    id: string,
    refusal: Refusal,
  ): Promise<{ kind: "refused" } | { kind: "stale" }> {
    const updated = await tx
      .update(owedEvents)
      .set({ status: "refused", refusalReason: refusal.reason, refusalIssues: refusal.issues })
      .where(and(eq(owedEvents.id, id), eq(owedEvents.status, "pending")))
      .returning({ id: owedEvents.id });
    return updated.length === 0 ? { kind: "stale" } : { kind: "refused" };
  }

  async backlog(tx: Transaction): Promise<{ oldestPendingAt: Date | null; refused: number }> {
    const [pending] = await tx
      .select({ oldest: min(owedEvents.createdAt) })
      .from(owedEvents)
      .where(eq(owedEvents.status, "pending"));
    const [refused] = await tx
      .select({ value: count() })
      .from(owedEvents)
      .where(eq(owedEvents.status, "refused"));
    return { oldestPendingAt: pending?.oldest ?? null, refused: refused?.value ?? 0 };
  }
}
