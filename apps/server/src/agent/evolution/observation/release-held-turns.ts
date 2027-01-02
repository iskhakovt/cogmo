/**
 * `held → pending`, `held_extracted → extracted`: put a conversation's held
 * memories turns back in the plan, a `held` turn once the fire's profile isn't
 * bound and a `held_extracted` one once the profile that extracted it isn't
 * (design/observation.md → Held).
 */

import type { Transaction, Transactor } from "../../../db/index.js";
import { type AgentStore, bindsUnseenUserRule } from "../../store/index.js";
import type { ObserverFire } from "../drain-pending-memories.js";
import { loadMemoryRuleBindings, type RuleAccessStore } from "../rule-access.js";

export interface ReleaseHeldTurnsDeps {
  runInTx: Transactor;
  store: Pick<
    AgentStore,
    "getMemoryRules" | "releaseHeldTurns" | "listHeldExtractedTurns" | "releaseHeldExtractedTurns"
  > &
    RuleAccessStore;
}

/** What of a conversation's held turns no rule binds any more. */
export async function findReleasable(
  store: Pick<AgentStore, "getMemoryRules" | "listHeldExtractedTurns"> & RuleAccessStore,
  tx: Transaction,
  fire: ObserverFire,
): Promise<{ held: boolean; extractedIds: ReadonlyArray<string> }> {
  const { conversationId } = fire;
  const heldExtracted = await store.listHeldExtractedTurns(tx, { conversationId });
  const bindings = await loadMemoryRuleBindings(tx, store, {
    profileIds: [fire.profileId, ...heldExtracted.map((t) => t.extraction.profileId)],
    userId: fire.userId,
  });
  const binds = (profileId: string, seesUserRules: boolean) =>
    bindsUnseenUserRule(bindings(profileId), seesUserRules);
  return {
    held: !binds(fire.profileId, fire.seesUserRules),
    extractedIds: heldExtracted
      .filter((t) => !binds(t.extraction.profileId, t.extraction.seesUserRules))
      .map((t) => t.id),
  };
}

export async function releaseHeldTurns(
  deps: ReleaseHeldTurnsDeps,
  args: { fire: ObserverFire },
): Promise<{ released: number }> {
  const { fire } = args;
  const { conversationId } = fire;
  return deps.runInTx(async (tx) => {
    const releasable = await findReleasable(deps.store, tx, fire);
    const held = releasable.held ? await deps.store.releaseHeldTurns(tx, { conversationId }) : 0;
    const extracted = await deps.store.releaseHeldExtractedTurns(tx, {
      ids: releasable.extractedIds,
    });
    return { released: held + extracted };
  });
}
