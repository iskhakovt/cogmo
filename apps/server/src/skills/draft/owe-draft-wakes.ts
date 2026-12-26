import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildSkillDraftWakeEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { SkillDraftStore } from "../store/drafts.js";

export interface OweDraftWakesDeps {
  runInTx: Transactor;
  draftStore: Pick<SkillDraftStore, "listOpenDraftIds">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/**
 * Owe a wake to every open draft, under the sweep's `runId`, so one whose
 * workflow was lost goes on. A repeat records the same ids. Resolves to the
 * number of open drafts.
 */
export async function oweDraftWakes(deps: OweDraftWakesDeps, runId: string): Promise<number> {
  const { open, refused } = await deps.runInTx(async (tx) => {
    const ids = await deps.draftStore.listOpenDraftIds(tx);
    const events = ids.map((draftId) =>
      buildSkillDraftWakeEvent({ draftId, cause: { kind: "run", runId } }),
    );
    return { open: ids.length, refused: refusedOf(await deps.owedEvents.record(tx, events)) };
  });
  if (refused.length > 0) logger.error({ refused }, "draft wakes refused");
  if (open > 0) void deps.relay.wake();
  return open;
}
