/**
 * The `turn-reconcile` Schedule's activities (design/turn-workflow.md →
 * Stranded work and the reconciler), each a use case with its deps bound at
 * boot. Log lines carry ids, kinds and counts only.
 */

import { logger } from "../../../logger.js";
import { resultActivity } from "../../../temporal/activity.js";
import type {
  StrandedTurn,
  TurnReconcileActivities,
} from "../../handle-message/turn-activities.js";
import { type AbandonTurnDeps, abandonTurn } from "./abandon-turn.js";
import { type ListOwedDeliveriesDeps, listOwedDeliveries } from "./list-owed-deliveries.js";
import { type ListOwedSettlementsDeps, listOwedSettlements } from "./list-owed-settlements.js";
import { type ListStrandedTurnsDeps, listStrandedTurns } from "./list-stranded-turns.js";
import { type RewakeSettlementDeps, rewakeSettlement } from "./rewake-settlement.js";

const log = logger.child({ component: "agent.turn-reconcile" });

export type TurnReconcileDeps = ListStrandedTurnsDeps &
  ListOwedSettlementsDeps &
  ListOwedDeliveriesDeps &
  RewakeSettlementDeps &
  AbandonTurnDeps;

/** @public registered by `boot/agent.ts` (turn step 5, W7b). */
export function createTurnReconcileActivities(deps: TurnReconcileDeps): TurnReconcileActivities {
  const abandon = resultActivity((args: StrandedTurn) => abandonTurn(deps, args), {
    conversation_not_found: "outcome",
  });
  return {
    async listStrandedTurns(args) {
      const found = await listStrandedTurns(deps, args);
      if (found.turns.length > 0) log.info({ count: found.turns.length }, "found stranded turns");
      return found;
    },
    async abandonTurn(args) {
      const outcome = await abandon(args);
      log.info(
        {
          turnId: args.turnId,
          conversationId: args.conversationId,
          outcome: outcome.ok ? outcome.value.kind : outcome.error.kind,
        },
        "abandoned a stranded turn",
      );
      return outcome;
    },
    async listOwedSettlements(args) {
      const found = await listOwedSettlements(deps, args);
      if (found.settlements.length > 0) {
        log.info({ count: found.settlements.length }, "found owed settlement wakes");
      }
      return found;
    },
    async rewakeSettlement(args) {
      const verdict = await rewakeSettlement(deps, args);
      log.info(
        { turnId: args.turnId, conversationId: args.conversationId, verdict: verdict.kind },
        "re-drove a settlement wake",
      );
      return verdict;
    },
    async listOwedDeliveries(args) {
      const found = await listOwedDeliveries(deps, args);
      if (found.deliveries.length > 0) {
        log.info({ count: found.deliveries.length }, "found owed deliveries of closed turns");
      }
      return found;
    },
  };
}
