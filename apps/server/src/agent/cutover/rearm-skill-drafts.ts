import { ok, type Result } from "neverthrow";
import type { SkillDraftStore } from "../../skills/store/drafts.js";
import { buildSkillDraftWakeEvent } from "../../temporal/events.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import type { Handover } from "./handover.js";
import { type OweInBatchesDeps, oweInBatches } from "./owe-again.js";

export interface RearmSkillDraftsDeps extends OweInBatchesDeps {
  draftStore: Pick<SkillDraftStore, "listOpenDraftIds">;
}

/**
 * The skill drafts' re-arm: a wake owed to every open one, under the
 * handover's id, whose workflow starts from its row. Resolves to the number
 * of wakes owed.
 */
export async function rearmSkillDrafts(
  deps: RearmSkillDraftsDeps,
  { id, createdAt }: Handover,
): Promise<Result<number, DispatchError>> {
  const open = await deps.runInTx((tx) =>
    deps.draftStore.listOpenDraftIds(tx, { createdBefore: createdAt }),
  );
  const wakes = open.map((draftId) =>
    buildSkillDraftWakeEvent({ draftId, cause: { kind: "run", runId: `handover-${id}` } }),
  );
  return ok(await oweInBatches(deps, "skill-draft", wakes));
}
