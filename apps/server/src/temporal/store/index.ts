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

/** A recorded event by its state, whatever its payload. */
export type RecordedEvent =
  { kind: "owed" } | { kind: "refused"; eventId: string; reason: OwedEventRefusal };

/** The refused outcomes of a `record`, for the owing use case to log once its transaction commits. */
export function refusedOf(
  outcomes: ReadonlyArray<RecordOutcome | RecordedEvent>,
): Array<{ eventId: string; reason: OwedEventRefusal }> {
  return outcomes.flatMap((outcome) =>
    match(outcome)
      .with({ kind: "owed" }, () => [])
      .with({ kind: "refused" }, ({ eventId, reason }) => [{ eventId, reason }])
      .exhaustive(),
  );
}

/** A refused row as an operator sees it: the event's name, never its data. */
export interface RefusedRow {
  id: string;
  eventId: string;
  /** `event.name` when it is a JSON string, null otherwise. */
  name: string | null;
  reason: OwedEventRefusal;
  issues: string;
  createdAt: Date;
}

/** The owed events an operator acts on, and how far the relay is behind. */
export interface OwedEventsView {
  /** Oldest first. */
  refused: ReadonlyArray<RefusedRow>;
  pending: { count: number; oldestAt: Date | null };
}

/**
 * An operator's conditional write on a refused row, keyed on the event id:
 * `stale` when the row is pending, `not_found` when no row holds the id.
 */
export type OperatorOutcome = { kind: "transitioned" } | { kind: "stale" } | { kind: "not_found" };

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
  /** How each of `eventIds` is recorded, pending or refused, by its id; an id no row holds is absent. */
  findRecorded(
    tx: Transaction,
    eventIds: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, RecordedEvent>>;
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
  /** Every refused row, and the pending rows' count and oldest creation. */
  inspect(tx: Transaction): Promise<OwedEventsView>;
  /** Return a refused row to `pending`, clearing its refusal. */
  retry(tx: Transaction, eventId: string): Promise<OperatorOutcome>;
  /** Delete a refused row. */
  discard(tx: Transaction, eventId: string): Promise<OperatorOutcome>;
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

    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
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

  async findRecorded(
    tx: Transaction,
    eventIds: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, RecordedEvent>> {
    if (eventIds.length === 0) return new Map();
    const rows = await tx
      .select({ eventId: owedEvents.eventId, reason: owedEvents.refusalReason })
      .from(owedEvents)
      .where(inArray(owedEvents.eventId, [...eventIds]));
    return new Map(
      // chk_owed_events_refusal sets the reason on the refused rows and no other.
      rows.map(({ eventId, reason }): [string, RecordedEvent] => [
        eventId,
        reason === null ? { kind: "owed" } : { kind: "refused", eventId, reason },
      ]),
    );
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

  async inspect(tx: Transaction): Promise<OwedEventsView> {
    const refused = await tx
      .select({
        id: owedEvents.id,
        eventId: owedEvents.eventId,
        // The name alone, and only a string one: the event's data never leaves the database here.
        name: sql<
          string | null
        >`CASE WHEN jsonb_typeof(${owedEvents.event} -> 'name') = 'string' THEN ${owedEvents.event} ->> 'name' END`,
        reason: owedEvents.refusalReason,
        issues: owedEvents.refusalIssues,
        createdAt: owedEvents.createdAt,
      })
      .from(owedEvents)
      .where(eq(owedEvents.status, "refused"))
      .orderBy(asc(owedEvents.id));
    const [pending] = await tx
      .select({ count: count(), oldestAt: min(owedEvents.createdAt) })
      .from(owedEvents)
      .where(eq(owedEvents.status, "pending"));
    return {
      refused: refused.map(({ reason, issues, ...row }): RefusedRow => {
        // chk_owed_events_refusal requires both on every refused row.
        if (reason === null || issues === null) {
          throw new Error(`owed events: refused ${row.eventId} has no refusal`);
        }
        return { ...row, reason, issues };
      }),
      pending: { count: pending?.count ?? 0, oldestAt: pending?.oldestAt ?? null },
    };
  }

  async retry(tx: Transaction, eventId: string): Promise<OperatorOutcome> {
    const updated = await tx
      .update(owedEvents)
      .set({ status: "pending", refusalReason: null, refusalIssues: null })
      .where(and(eq(owedEvents.eventId, eventId), eq(owedEvents.status, "refused")))
      .returning({ id: owedEvents.id });
    return updated.length === 0 ? this.#missed(tx, eventId) : { kind: "transitioned" };
  }

  async discard(tx: Transaction, eventId: string): Promise<OperatorOutcome> {
    const deleted = await tx
      .delete(owedEvents)
      .where(and(eq(owedEvents.eventId, eventId), eq(owedEvents.status, "refused")))
      .returning({ id: owedEvents.id });
    return deleted.length === 0 ? this.#missed(tx, eventId) : { kind: "transitioned" };
  }

  /** Why a conditional write on `eventId` touched no row. */
  async #missed(tx: Transaction, eventId: string): Promise<OperatorOutcome> {
    const [row] = await tx
      .select({ id: owedEvents.id })
      .from(owedEvents)
      .where(eq(owedEvents.eventId, eventId));
    return row === undefined ? { kind: "not_found" } : { kind: "stale" };
  }
}
