/**
 * The operator's catch-up over conversations no idle fire will come for
 * (design/observation.md → Follow-ups → Catch-up): which ones have turns left
 * to read, and which of them the daily budget has room to start now.
 */

import * as R from "remeda";
import type { Transactor } from "../../db/index.js";
import type { DefinedEvent } from "../../temporal/event-publisher.js";
import type { AgentStore, UnreadTurnCounts } from "../store/index.js";
import { budgetWindowStart, dailyBudget } from "./observation/daily-budget.js";
import { delayedBacklogEvent } from "./observation/follow-up.js";

/**
 * Seconds between two conversations' first fires. All at once, they would take
 * the activity slots the chat turns run on, and each would read the daily
 * budget before any had recorded a call.
 */
const START_INTERVAL_SECONDS = 15;

export interface CatchUpDeps {
  runInTx: Transactor;
  store: Pick<AgentStore, "listUnreadTurnCounts" | "listFireCalls">;
  clock: () => Date;
}

/** A conversation with unread turns, and whether today's budget has room to start it. */
export interface BacklogConversation extends UnreadTurnCounts {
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
    const unread = await store.listUnreadTurnCounts(tx);
    const left = new Map<string, number>();
    for (const userId of R.unique(unread.map((c) => c.userId))) {
      const calls = await store.listFireCalls(tx, { userId, since: budgetWindowStart(now) });
      left.set(userId, dailyBudget(calls, now).left);
    }
    return unread.map((conversation) => {
      const available = left.get(conversation.userId) ?? 0;
      left.set(conversation.userId, available - conversation.corrections - conversation.memories);
      return { ...conversation, admitted: available > 0 };
    });
  });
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
