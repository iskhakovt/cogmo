/**
 * `/repair`'s retry-now for a paused turn (design/turn-workflow.md → Pauses):
 * inside the repair's transaction, an owed `turn/resume.requested` for the
 * conversation's held turn and its generation, when that turn is `paused`.
 * The id is one per generation, so a repeated `/repair` within one pause
 * records the same row while it is pending. The event carries the turn row's
 * conversation id, so the caller's spelling of it reaches no payload. The
 * read takes no conversation lock: a pause that ends meanwhile leaves a
 * request for a generation the turn's validator rejects.
 */

import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { buildTurnResumeRequestedEvent } from "../../temporal/events.js";
import type { OwedEventRefusal, OwedEventStore } from "../../temporal/store/index.js";
import type { Turn, TurnStore } from "../store/turns.js";

export interface RecordTurnResumeDeps {
  turnStore: Pick<TurnStore, "findHeldTurn">;
  owedEvents: Pick<OwedEventStore, "record">;
}

/**
 * `requested`: the resume is owed, and the relay publishes it after the
 * commit. `refused`: a row with the event's id is refused and waits for an
 * operator, so nothing new is owed. `not_paused`: the conversation holds no
 * paused turn, and nothing is recorded.
 */
export type RecordTurnResumeOutcome =
  | { kind: "requested"; turnId: string; generation: number; eventId: string }
  | {
      kind: "refused";
      turnId: string;
      generation: number;
      eventId: string;
      reason: OwedEventRefusal;
    }
  | { kind: "not_paused" };

export async function recordTurnResume(
  deps: RecordTurnResumeDeps,
  tx: Transaction,
  args: { conversationId: string },
): Promise<RecordTurnResumeOutcome> {
  const held = await deps.turnStore.findHeldTurn(tx, args.conversationId);
  if (held === undefined) return { kind: "not_paused" };
  return match(held)
    .returnType<Promise<RecordTurnResumeOutcome>>()
    .with({ status: "paused" }, (paused) => recordPaused(deps, tx, paused))
    .with(
      { status: "open" },
      { status: "completed" },
      { status: "interrupted" },
      { status: "failed" },
      async () => ({ kind: "not_paused" }),
    )
    .exhaustive();
}

/** The event for the paused turn's generation, from the row's own conversation id. */
async function recordPaused(
  deps: RecordTurnResumeDeps,
  tx: Transaction,
  held: Turn,
): Promise<RecordTurnResumeOutcome> {
  const event = buildTurnResumeRequestedEvent({
    conversationId: held.conversationId,
    turnId: held.id,
    generation: held.pauses,
  });
  const [recorded] = await deps.owedEvents.record(tx, [event]);
  // `record` returns one outcome per distinct event id.
  if (recorded === undefined) throw new Error(`turn resume: no outcome for ${event.id}`);
  const unit = { turnId: held.id, generation: held.pauses, eventId: event.id };
  return match(recorded)
    .returnType<RecordTurnResumeOutcome>()
    .with({ kind: "owed" }, () => ({ kind: "requested", ...unit }))
    .with({ kind: "refused" }, ({ reason }) => ({ kind: "refused", ...unit, reason }))
    .exhaustive();
}
