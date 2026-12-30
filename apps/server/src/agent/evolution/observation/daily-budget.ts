/** The Observer's daily budget of turn model calls per user (design/observation.md → Follow-ups). */

import * as R from "remeda";

/** Turn model calls a user's fires may make in 24 hours, both phases together. */
export const OBSERVER_TURN_CALLS_PER_DAY = 400;

const DAY_MS = 24 * 60 * 60 * 1000;

/** One recorded fire's calls. */
export interface FireCalls {
  createdAt: Date;
  modelCalls: number;
}

export interface DailyBudget {
  /** Calls the window still admits; 0 when it is spent. */
  left: number;
  /** Seconds until enough of the window's fires have left it to admit a call; null while some are left. */
  resumesInSeconds: number | null;
}

/** When the budget's window opens: fires recorded before it no longer count. */
export function budgetWindowStart(now: Date): Date {
  return new Date(now.getTime() - DAY_MS);
}

/** What the window's fires leave of the budget. */
export function dailyBudget(fires: ReadonlyArray<FireCalls>, now: Date): DailyBudget {
  const used = R.sumBy(fires, (f) => f.modelCalls);
  if (used < OBSERVER_TURN_CALLS_PER_DAY) {
    return { left: OBSERVER_TURN_CALLS_PER_DAY - used, resumesInSeconds: null };
  }
  // Oldest first, until the calls still in the window are under the budget.
  let counted = used;
  for (const fire of R.sortBy(fires, (f) => f.createdAt.getTime())) {
    counted -= fire.modelCalls;
    if (counted < OBSERVER_TURN_CALLS_PER_DAY) {
      const freedAt = fire.createdAt.getTime() + DAY_MS;
      return {
        left: 0,
        resumesInSeconds: Math.max(1, Math.ceil((freedAt - now.getTime()) / 1000)),
      };
    }
  }
  throw new Error("unreachable: with every fire out of the window nothing is counted");
}
