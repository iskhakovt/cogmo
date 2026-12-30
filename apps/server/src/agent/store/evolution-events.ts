import { and, desc, eq, gt } from "drizzle-orm";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import type { EvolutionEventPayload } from "../evolution/event-schema.js";
import type { FireCalls } from "../evolution/observation/daily-budget.js";
import { type EvolutionTriggerValue, evolutionEvents } from "./schema.js";

/**
 * One persisted row from `evolution_events`. `payload` carries the validated
 * `EvolutionEventPayloadSchema` shape (the `ObserverResult` projection).
 */
export interface EvolutionEventRow {
  id: string;
  conversationId: string;
  userId: string;
  triggeredBy: EvolutionTriggerValue;
  payload: EvolutionEventPayload;
  createdAt: Date;
}

/** The `evolution_events` rows: the append-only audit log of processed Observer fires. */
export interface EvolutionEventStore {
  /**
   * Append one `evolution_events` row capturing a processed Observer fire.
   * Called by the Observer (autonomous + manual). Keyed on `runId`: a repeat
   * returns the row the run wrote; a null one inserts. `userId` is resolved by
   * the caller from the conversation — the denormalised column lets the
   * `/learned` digest scan by user without joining `conversations`.
   */
  recordEvolutionEvent(
    tx: Transaction,
    params: {
      runId: string | null;
      conversationId: string;
      userId: string;
      triggeredBy: EvolutionTriggerValue;
      payload: EvolutionEventPayload;
    },
  ): Promise<{ id: string }>;

  /**
   * The turn model calls each of the user's fires since `since` made, for the
   * daily budget. A row older than the count reads as none.
   */
  listFireCalls(
    tx: Transaction,
    params: { userId: string; since: Date },
  ): Promise<ReadonlyArray<FireCalls>>;

  /**
   * List evolution events for a user, newest-first. Used by the `/learned`
   * digest. `limit` caps the result; default 10 — the Telegram digest
   * shows at most ten rows and any more would scroll off screen anyway.
   */
  listEvolutionEvents(
    tx: Transaction,
    userId: string,
    opts?: { limit?: number },
  ): Promise<ReadonlyArray<EvolutionEventRow>>;

  /**
   * Load a single evolution event by id. Returns undefined when not found
   * OR when the row belongs to another user — same probing-protection
   * shape as `scheduling.*` and `/repair`. Caller passes their resolved
   * `userId` and surfaces undefined as "not found" without leaking the
   * existence of another user's rows.
   */
  getEvolutionEvent(
    tx: Transaction,
    userId: string,
    id: string,
  ): Promise<EvolutionEventRow | undefined>;
}

export class DrizzleEvolutionEventStore implements EvolutionEventStore {
  async recordEvolutionEvent(
    tx: Transaction,
    params: {
      runId: string | null;
      conversationId: string;
      userId: string;
      triggeredBy: EvolutionTriggerValue;
      payload: EvolutionEventPayload;
    },
  ): Promise<{ id: string }> {
    return single(
      await tx
        .insert(evolutionEvents)
        .values({
          runId: params.runId,
          conversationId: params.conversationId,
          userId: params.userId,
          triggeredBy: params.triggeredBy,
          payload: params.payload,
        })
        // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
        .onConflictDoUpdate({
          target: evolutionEvents.runId,
          set: { runId: params.runId },
        })
        .returning({ id: evolutionEvents.id }),
    );
  }

  async listFireCalls(
    tx: Transaction,
    params: { userId: string; since: Date },
  ): Promise<ReadonlyArray<FireCalls>> {
    const rows = await tx
      .select({ payload: evolutionEvents.payload, createdAt: evolutionEvents.createdAt })
      .from(evolutionEvents)
      .where(
        and(eq(evolutionEvents.userId, params.userId), gt(evolutionEvents.createdAt, params.since)),
      );
    return rows.map(({ payload: { turns }, createdAt }) => ({
      createdAt,
      modelCalls:
        turns === undefined ? 0 : turns.corrections.modelCalls + turns.memories.modelCalls,
    }));
  }

  async listEvolutionEvents(
    tx: Transaction,
    userId: string,
    opts?: { limit?: number },
  ): Promise<ReadonlyArray<EvolutionEventRow>> {
    const limit = opts?.limit ?? 10;
    return tx
      .select()
      .from(evolutionEvents)
      .where(eq(evolutionEvents.userId, userId))
      .orderBy(desc(evolutionEvents.createdAt))
      .limit(limit);
  }

  async getEvolutionEvent(
    tx: Transaction,
    userId: string,
    id: string,
  ): Promise<EvolutionEventRow | undefined> {
    const rows = await tx
      .select()
      .from(evolutionEvents)
      .where(and(eq(evolutionEvents.id, id), eq(evolutionEvents.userId, userId)))
      .limit(1);
    return rows[0];
  }
}
