/**
 * The `turn-retention` Schedule's activity (design/turn-workflow.md →
 * Retention), its deps bound at boot: the namespace's retention is read once
 * per sweep, then the terminal-turn path runs before the age path, so the age
 * path's owner reads see only what the first left. The sweep heartbeats, and
 * stops between batches and owner reads once the attempt is cancelled or
 * timed out. Log lines carry counts only.
 */

import type { Transactor } from "../../../db/index.js";
import { logger } from "../../../logger.js";
import { heartbeating } from "../../../temporal/heartbeat.js";
import type { TurnRetentionActivities } from "../../handle-message/turn-activities.js";
import type { TurnRetentionStore } from "../../store/index.js";
import type { OwnerWorkflows } from "../reconcile/owner-workflows.js";
import { sweepAgedDeliveries } from "./sweep-aged-deliveries.js";
import { sweepTerminalTurns } from "./sweep-terminal-turns.js";

const log = logger.child({ component: "agent.turn-retention" });

export interface TurnRetentionDeps {
  runInTx: Transactor;
  turnRetentionStore: Pick<
    TurnRetentionStore,
    "sweepTerminalTurns" | "listAgedDeliveries" | "deleteAgedDeliveries"
  >;
  owners: Pick<OwnerWorkflows, "status" | "retentionMs">;
  now: () => Date;
}

export function createTurnRetentionActivities(deps: TurnRetentionDeps): TurnRetentionActivities {
  return {
    async sweepTurnRows(args) {
      const sweep = await heartbeating(async (signal) => {
        const createdBefore = new Date(deps.now().getTime() - (await deps.owners.retentionMs()));
        const bounds = { createdBefore, ...args, signal };
        const terminal = await sweepTerminalTurns(deps, bounds);
        const aged = await sweepAgedDeliveries(deps, bounds);
        return {
          turns: terminal.turns,
          deliveries: terminal.deliveries + aged.deleted,
          lostDeliveries: aged.owed,
        };
      });
      if (sweep.turns > 0 || sweep.deliveries > 0) {
        log.info({ ...sweep }, "swept turn rows past retention");
      }
      return sweep;
    },
  };
}
