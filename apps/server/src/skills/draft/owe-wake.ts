import type { Transaction, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildSkillDraftWakeEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { SkillDraftStore } from "../store/drafts.js";

/** What every edge transition of a draft needs. */
export interface DraftEdgeDeps {
  runInTx: Transactor;
  draftStore: SkillDraftStore;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

type WakeEvent = Parameters<typeof buildSkillDraftWakeEvent>[0];

/** Owe the draft's wake in the transaction that moved it. A refused one waits for the hourly sweep. */
export async function oweDraftWake(
  tx: Transaction,
  deps: Pick<DraftEdgeDeps, "owedEvents">,
  event: WakeEvent,
): Promise<void> {
  const refused = refusedOf(await deps.owedEvents.record(tx, [buildSkillDraftWakeEvent(event)]));
  if (refused.length > 0) logger.error({ draftId: event.draftId, refused }, "draft wake refused");
}

/**
 * Owe the wake of the draft that waits on `deployId`, the row's own id rather
 * than a caller's spelling of it, in the transaction that resolves the deploy.
 * The skill runner is built before the relay and may run in the CLI, so nothing
 * wakes the relay here: one of its passes, every 30 s, sends the event.
 */
export async function oweAwaitingDraftWake(
  tx: Transaction,
  drafts: { store: SkillDraftStore; owedEvents: Pick<OwedEventStore, "record"> },
  deployId: string,
): Promise<void> {
  const draft = await drafts.store.getDraftAwaiting(tx, deployId);
  if (draft === undefined) return;
  await oweDraftWake(tx, drafts, { draftId: draft.id, cause: { kind: "deploy", deployId } });
}
