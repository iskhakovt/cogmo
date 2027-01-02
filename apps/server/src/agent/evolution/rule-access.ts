/**
 * Which rules a fire may show its profile's model (design/evolution.md →
 * Scope). The access is read with the rules, in the caller's transaction, so a
 * class restricted or a grant withdrawn since the fire began already counts.
 */

import * as R from "remeda";
import type { Transaction } from "../../db/index.js";
import { mayBeShown } from "../memory-access.js";
import type { MemoryOrigin } from "../memory-tags.js";
import {
  type AgentStore,
  type MemoryRule,
  memoryRulesFor,
  type RuleScope,
} from "../store/index.js";
import { loadReaders } from "../turn-service.js";

export type RuleAccessStore = Pick<AgentStore, "getProfile" | "listProfileClasses">;

/** What a profile may be shown now; a profile that is gone, what one without a class may. */
async function accessOf(
  tx: Transaction,
  store: RuleAccessStore,
  userId: string,
  profileId: string,
): ReturnType<typeof loadReaders> {
  return loadReaders(tx, { agentStore: store }, userId, await store.getProfile(tx, profileId));
}

/** The rules the fire's profile may be shown. */
export async function loadFireRuleScope(
  tx: Transaction,
  store: RuleAccessStore,
  fire: Omit<RuleScope, "mayBeShown">,
): Promise<RuleScope> {
  const { profileId, userId, seesUserRules } = fire;
  const access = await accessOf(tx, store, userId, profileId);
  return { profileId, userId, seesUserRules, mayBeShown: access.mayBeShown };
}

/**
 * The rules a turn of `origin` is matched against: of those the fire's profile
 * may be shown, the ones of the turn's own origin and the ones a profile of its
 * class, cleared for no other, may be shown. So a cleared profile's open turn
 * doesn't reinforce or repeat a restricted rule: it learns an open one.
 */
export async function loadTurnRuleScope(
  tx: Transaction,
  store: RuleAccessStore,
  fire: Omit<RuleScope, "mayBeShown">,
  origin: MemoryOrigin,
): Promise<RuleScope> {
  const { profileId, userId, seesUserRules } = fire;
  const access = await accessOf(tx, store, userId, profileId);
  const speaker = { scope: null, speakerClass: origin.kind === "class" ? origin.name : null };
  return {
    profileId,
    userId,
    seesUserRules,
    mayBeShown: (of) =>
      access.mayBeShown(of) &&
      (R.isDeepEqual(of, origin) || mayBeShown(speaker, of, access.classes)),
  };
}

/**
 * The live `memory` rules that bind what each of `profileIds` stores: those the
 * profile may be shown.
 */
export async function loadMemoryRuleBindings(
  tx: Transaction,
  store: RuleAccessStore & Pick<AgentStore, "getMemoryRules">,
  args: { userId: string; profileIds: ReadonlyArray<string> },
): Promise<(profileId: string) => ReadonlyArray<MemoryRule>> {
  const { userId } = args;
  const profileIds = R.unique(args.profileIds);
  const rules = await store.getMemoryRules(tx, { profileIds, userId });
  const bound = new Map<string, ReadonlyArray<MemoryRule>>();
  for (const id of profileIds) {
    const own = memoryRulesFor(rules, id);
    // Only a learned rule asks what the profile may be shown.
    if (own.every((r) => r.origin === null)) {
      bound.set(id, own);
      continue;
    }
    const { mayBeShown: shown } = await accessOf(tx, store, userId, id);
    bound.set(
      id,
      own.filter((r) => r.origin === null || shown(r.origin)),
    );
  }
  return (profileId) => bound.get(profileId) ?? [];
}
