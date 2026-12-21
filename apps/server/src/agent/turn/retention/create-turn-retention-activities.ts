/**
 * The `turn-retention` Schedule's activity (design/turn-workflow.md →
 * Retention), its deps bound at boot: the namespace's retention is read once
 * per sweep, then the terminal-turn path runs before the age path, so the age
 * path's owner reads see only what the first left. Log lines carry counts
 * only.
 */

import { logger } from "../../../logger.js";
import type { TurnRetentionActivities } from "../../handle-message/turn-activities.js";
import type { OwnerWorkflows } from "../reconcile/owner-workflows.js";
import { type SweepAgedDeliveriesDeps, sweepAgedDeliveries } from "./sweep-aged-deliveries.js";
import { type SweepTerminalTurnsDeps, sweepTerminalTurns } from "./sweep-terminal-turns.js";

const log = logger.child({ component: "agent.turn-retention" });

export type TurnRetentionDeps = SweepTerminalTurnsDeps &
  SweepAgedDeliveriesDeps & {
    owners: Pick<OwnerWorkflows, "status" | "retentionMs">;
    now: () => Date;
  };

export function createTurnRetentionActivities(deps: TurnRetentionDeps): TurnRetentionActivities {
  return {
    async sweepTurnRows(args) {
      const createdBefore = new Date(deps.now().getTime() - (await deps.owners.retentionMs()));
      const bounds = { createdBefore, ...args };
      const terminal = await sweepTerminalTurns(deps, bounds);
      const aged = await sweepAgedDeliveries(deps, bounds);
      const sweep = {
        turns: terminal.turns,
        deliveries: terminal.deliveries + aged.deleted,
        lostDeliveries: aged.owed,
      };
      if (sweep.lostDeliveries > 0) {
        log.warn({ ...sweep }, "deleted owed deliveries past retention, their owners closed");
      } else if (sweep.turns > 0 || sweep.deliveries > 0) {
        log.info({ ...sweep }, "swept turn rows past retention");
      }
      return sweep;
    },
  };
}
