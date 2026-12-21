/**
 * The retention sweep's age path (design/turn-workflow.md → Retention): every
 * `reply_deliveries` row created before the cutoff whose owner workflow the
 * server reports closed or doesn't know, whatever its status. A row still
 * `owed` so deleted is a reply lost to its session; a row whose owner is
 * running is kept. Pages are read by id; each page's owners are asked
 * outside any transaction, then its rows deleted in one. Each committed page
 * that deleted an `owed` row is logged at once, so a later failure loses no
 * report. Once `signal` aborts, the sweep stops before the next owner read and
 * deletes nothing more. Once `deadline` passes, it stops before the next owner
 * read, deletes the page's rows already resolved, and ends the run, so each
 * run deletes what it resolved whatever an owner read costs; the rest wait for
 * the next run.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import { logger } from "../../../logger.js";
import type { AgedDeliveryRow, TurnRetentionStore } from "../../store/index.js";
import type { OwnerStatus, OwnerWorkflows } from "../reconcile/owner-workflows.js";

const log = logger.child({ component: "agent.turn-retention" });

export interface SweepAgedDeliveriesDeps {
  runInTx: Transactor;
  turnRetentionStore: Pick<TurnRetentionStore, "listAgedDeliveries" | "deleteAgedDeliveries">;
  owners: Pick<OwnerWorkflows, "status">;
  now: () => Date;
}

/** Pages of `batchSize` rows, at most `maxBatches`, until one comes back short or `deadline` passes. */
export async function sweepAgedDeliveries(
  deps: SweepAgedDeliveriesDeps,
  args: {
    createdBefore: Date;
    batchSize: number;
    maxBatches: number;
    signal: AbortSignal;
    deadline: Date;
  },
): Promise<{ deleted: number; owed: number }> {
  const total = { deleted: 0, owed: 0 };
  // Rows of one reply share their owner: ask once per sweep.
  const owners = new Map<string, Promise<OwnerStatus>>();
  const ownerOf = (id: string) => {
    const known = owners.get(id);
    if (known !== undefined) return known;
    const status = deps.owners.status(id);
    owners.set(id, status);
    return status;
  };
  let afterId: string | null = null;
  const spent = () => deps.now().getTime() >= args.deadline.getTime();
  for (let batch = 0; batch < args.maxBatches && !args.signal.aborted && !spent(); batch++) {
    const cursor: string | null = afterId;
    const page: ReadonlyArray<AgedDeliveryRow> = await deps.runInTx((tx) =>
      deps.turnRetentionStore.listAgedDeliveries(tx, {
        createdBefore: args.createdBefore,
        afterId: cursor,
        limit: args.batchSize,
      }),
    );
    const deliveryIds: string[] = [];
    let resolved = 0;
    for (const row of page) {
      if (args.signal.aborted) return total;
      if (spent()) break;
      if (ownerClosed(await ownerOf(row.ownerWorkflowId))) deliveryIds.push(row.deliveryId);
      resolved += 1;
    }
    if (args.signal.aborted) return total;
    const deleted = await deps.runInTx((tx) =>
      deps.turnRetentionStore.deleteAgedDeliveries(tx, {
        deliveryIds,
        createdBefore: args.createdBefore,
      }),
    );
    total.deleted += deleted.deleted;
    total.owed += deleted.owed;
    if (deleted.owed > 0) {
      log.warn(
        { ...deleted },
        "deleted owed deliveries past retention, their owners closed or unknown",
      );
    }
    const last = page.at(-1);
    if (last === undefined || page.length < args.batchSize || resolved < page.length) break;
    afterId = last.deliveryId;
  }
  return total;
}

/** Whether the owner can no longer write the row: closed, or unknown to the server. */
function ownerClosed(owner: OwnerStatus): boolean {
  return match(owner)
    .with({ kind: "running" }, () => false)
    .with({ kind: "closed" }, { kind: "unknown" }, () => true)
    .exhaustive();
}
