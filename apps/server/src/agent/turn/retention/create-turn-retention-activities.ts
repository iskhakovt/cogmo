/**
 * The `turn-retention` Schedule's activity (design/turn-workflow.md →
 * Retention), its deps bound at boot: the namespace's retention is read once
 * per sweep, then the terminal-turn path runs before the age path, so the age
 * path's owner reads see only what the first left. The sweep heartbeats, and
 * stops between batches and owner reads once the attempt is cancelled or
 * timed out. Log lines carry counts, a turn's id and an error's class.
 */

import type { Transactor } from "../../../db/index.js";
import { logger } from "../../../logger.js";
import { heartbeating } from "../../../temporal/heartbeat.js";
import type { AttachmentStore } from "../../../transport/attachment-store.js";
import type { TurnRetentionActivities } from "../../handle-message/turn-activities.js";
import type { TurnRetentionStore } from "../../store/index.js";
import type { OwnerWorkflows } from "../reconcile/owner-workflows.js";
import { sweepAgedDeliveries } from "./sweep-aged-deliveries.js";
import { sweepTerminalTurns } from "./sweep-terminal-turns.js";

const log = logger.child({ component: "agent.turn-retention" });

/**
 * How long the age path may spend on owner reads, from the attempt's start:
 * well inside `sweepTurnRows`' 5 min start-to-close, so a run that spends it
 * still deletes what it resolved.
 */
const TURN_RETENTION_BUDGET_MS = 3 * 60_000;

/**
 * The longest one owner read may take before it is cancelled and its row left
 * unresolved: the budget, one read and the delete stay inside the 5 min
 * start-to-close.
 */
const TURN_RETENTION_OWNER_READ_MS = 60_000;

/** How long a turn that wrote generated objects waits after its newest tool row. */
const TURN_OBJECT_WAIT_MS = 60 * 60_000;

/**
 * When the terminal path takes its last turn to the bucket, from the
 * attempt's start, and how long one turn's objects may take: the two add up
 * to about 75 s at most, and a slow bucket leaves the age path its own time.
 */
const TURN_RETENTION_OBJECTS_MS = 60_000;
const TURN_RETENTION_TURN_OBJECTS_MS = 15_000;

export interface TurnRetentionDeps {
  runInTx: Transactor;
  turnRetentionStore: Pick<
    TurnRetentionStore,
    | "listSweepableTurns"
    | "readSettledToolCalls"
    | "sweepTerminalTurns"
    | "listAgedDeliveries"
    | "deleteAgedDeliveries"
  >;
  attachments: Pick<AttachmentStore, "list" | "delete">;
  /** A number in [0, 1), which orders a page's turns for the bucket. */
  random: () => number;
  owners: Pick<OwnerWorkflows, "status" | "retentionMs">;
  now: () => Date;
}

export function createTurnRetentionActivities(deps: TurnRetentionDeps): TurnRetentionActivities {
  return {
    async sweepTurnRows(args) {
      const sweep = await heartbeating(async (signal) => {
        const startedAt = deps.now().getTime();
        const deadline = new Date(startedAt + TURN_RETENTION_BUDGET_MS);
        const createdBefore = new Date(deps.now().getTime() - (await deps.owners.retentionMs()));
        const bounds = {
          createdBefore,
          ...args,
          signal,
          deadline,
          ownerReadMs: TURN_RETENTION_OWNER_READ_MS,
        };
        const terminal = await sweepTerminalTurns(deps, {
          ...bounds,
          toolRowsBefore: new Date(startedAt - TURN_OBJECT_WAIT_MS),
          objectsDeadline: new Date(startedAt + TURN_RETENTION_OBJECTS_MS),
          turnObjectsMs: TURN_RETENTION_TURN_OBJECTS_MS,
        });
        const aged = await sweepAgedDeliveries(deps, bounds);
        return {
          turns: terminal.turns,
          deliveries: terminal.deliveries + aged.deleted,
          lostDeliveries: aged.owed,
          objects: terminal.objects,
          objectTurnsFailed: terminal.objectTurnsFailed,
          objectTurnsWaiting: terminal.objectTurnsWaiting,
        };
      });
      if (sweep.objectTurnsFailed > 0) {
        log.warn({ ...sweep }, "swept turn rows past retention; some turns' objects failed");
      } else if (Object.values(sweep).some((count) => count > 0)) {
        log.info({ ...sweep }, "swept turn rows past retention");
      }
      return sweep;
    },
  };
}
