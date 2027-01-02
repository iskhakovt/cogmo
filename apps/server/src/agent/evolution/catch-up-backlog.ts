/**
 * The operator's catch-up over conversations no idle fire will come for
 * (design/observation.md → Follow-ups → Catch-up): which ones have turns left
 * to read, and which of them the daily budget has room to start now.
 */

import type { Transaction, Transactor } from "../../db/index.js";
import type { DefinedEvent } from "../../temporal/event-publisher.js";
import { admitsFirstParty } from "../core-memory/scope.js";
import type { AgentStore, UnreadTurnCounts } from "../store/index.js";
import { budgetWindowStart, dailyBudget } from "./observation/daily-budget.js";
import { delayedBacklogEvent } from "./observation/follow-up.js";
import { findReleasable } from "./observation/release-held-turns.js";

/**
 * Seconds between two conversations' first fires. All at once, they would take
 * the activity slots the chat turns run on, and each would read the daily
 * budget before any had recorded a call.
 */
const START_INTERVAL_SECONDS = 15;

export interface CatchUpDeps {
  runInTx: Transactor;
  store: Pick<
    AgentStore,
    | "listUnreadTurnCounts"
    | "listFireCalls"
    | "getConversation"
    | "getProfile"
    | "getMemoryRules"
    | "listProfileClasses"
    | "listHeldExtractedTurns"
  >;
  clock: () => Date;
}

/** A conversation with unread turns, and whether today's budget has room to start it. */
export interface BacklogConversation {
  conversationId: string;
  corrections: number;
  memories: number;
  admitted: boolean;
}

/**
 * The backlog, oldest conversation first. Each user's conversations are
 * admitted while their unread turns, one call per phase each, leave some of the
 * daily budget. The last one admitted may pass it: its own fires then wait for
 * the budget and go on.
 */
export async function planCatchUp(deps: CatchUpDeps): Promise<ReadonlyArray<BacklogConversation>> {
  const { store } = deps;
  const now = deps.clock();
  return deps.runInTx(async (tx) => {
    const backlog: BacklogConversation[] = [];
    const left = new Map<string, number>();
    for (const counts of await store.listUnreadTurnCounts(tx)) {
      const { conversationId, userId, corrections } = counts;
      const memories = counts.memories + (await countReleasable(store, tx, counts));
      if (corrections + memories === 0) continue;
      const available =
        left.get(userId) ??
        dailyBudget(await store.listFireCalls(tx, { userId, since: budgetWindowStart(now) }), now)
          .left;
      left.set(userId, available - corrections - memories);
      backlog.push({ conversationId, corrections, memories, admitted: available > 0 });
    }
    return backlog;
  });
}

/** The held turns a fire would release first and then read. */
async function countReleasable(
  store: CatchUpDeps["store"],
  tx: Transaction,
  counts: UnreadTurnCounts,
): Promise<number> {
  const { conversationId, userId, held, heldExtracted } = counts;
  if (held + heldExtracted === 0) return 0;
  const conversation = await store.getConversation(tx, conversationId);
  const profile = conversation && (await store.getProfile(tx, conversation.profileId));
  if (profile === undefined) return 0;
  const releasable = await findReleasable(store, tx, {
    conversationId,
    userId,
    profileId: profile.id,
    seesUserRules: admitsFirstParty(profile),
  });
  return (releasable.held ? held : 0) + releasable.extractedIds.length;
}

/**
 * One chain start per admitted conversation, spread out. `requestId` names the
 * operator's one command, so a repeated send starts nothing twice.
 */
export function catchUpEvents(
  backlog: ReadonlyArray<BacklogConversation>,
  requestId: string,
): DefinedEvent[] {
  return backlog
    .filter((c) => c.admitted)
    .map(({ conversationId }, i) =>
      delayedBacklogEvent({
        conversationId,
        chain: 0,
        runId: `catch-up:${requestId}:${conversationId}`,
        delaySeconds: i * START_INTERVAL_SECONDS,
      }),
    );
}
