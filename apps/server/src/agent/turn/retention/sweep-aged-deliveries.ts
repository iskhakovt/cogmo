/**
 * The retention sweep's age path (design/turn-workflow.md → Retention): every
 * `reply_deliveries` row created before the cutoff whose owner workflow the
 * server reports closed or doesn't know, whatever its status. A row still
 * `owed` so deleted is a reply lost to its session; a row whose owner is
 * running is kept. Pages are read by id; each page's owners are asked
 * outside any transaction, then its rows deleted in one. Each committed page
 * that deleted an `owed` row is logged at once, so a later failure loses no
 * report. Once `signal` aborts, the sweep stops before the next owner read and
 * deletes nothing more, its delete included if the abort lands while the
 * transaction waits. The sweep waits `ownerReadMs` for each owner read, its
 * row then unresolved; the call itself ends at its deadline just after. Once `deadline` passes, or a read is cancelled, the sweep
 * deletes the page's rows already resolved and ends the run, so each run
 * deletes what it resolved within `deadline` plus one read; the rest wait for
 * the next run.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import { logger } from "../../../logger.js";
import type { AgedDeliveryRow, TurnRetentionStore } from "../../store/index.js";
import type { OwnerStatus, OwnerWorkflows } from "../reconcile/owner-workflows.js";

/** How far past the sweep's wait an owner read's own deadline lies. */
const OWNER_READ_GRACE_MS = 5_000;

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
    ownerReadMs: number;
  },
): Promise<{ deleted: number; owed: number }> {
  const total = { deleted: 0, owed: 0 };
  // Rows of one reply share their owner: ask once per sweep.
  const owners = new Map<string, Promise<OwnerStatus>>();
  const ownerOf = (id: string) => {
    const known = owners.get(id);
    if (known !== undefined) return known;
    // The call's own bound, a little past the wait's, so the wait ends first.
    const status = deps.owners.status(
      id,
      new Date(deps.now().getTime() + args.ownerReadMs + OWNER_READ_GRACE_MS),
    );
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
      const read = AbortSignal.any([args.signal, AbortSignal.timeout(args.ownerReadMs)]);
      const owner = await untilAborted(ownerOf(row.ownerWorkflowId), read);
      if (owner === null) break;
      if (ownerClosed(owner)) deliveryIds.push(row.deliveryId);
      resolved += 1;
    }
    if (args.signal.aborted) return total;
    const deleted = await deps.runInTx(async (tx) =>
      args.signal.aborted
        ? { deleted: 0, owed: 0 }
        : deps.turnRetentionStore.deleteAgedDeliveries(tx, {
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
    if (args.signal.aborted) return total;
    const last = page.at(-1);
    if (last === undefined || page.length < args.batchSize || resolved < page.length) break;
    afterId = last.deliveryId;
  }
  return total;
}

/**
 * The read's status, or null once `signal` aborts first: the read is
 * unresolved, whatever the call does after. A failure before the abort is
 * the read's own and propagates.
 */
function untilAborted(
  read: Promise<OwnerStatus>,
  signal: AbortSignal,
): Promise<OwnerStatus | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const unresolved = () => resolve(null);
    signal.addEventListener("abort", unresolved, { once: true });
    read.then(
      (status) => {
        signal.removeEventListener("abort", unresolved);
        resolve(status);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", unresolved);
        if (signal.aborted) resolve(null);
        else reject(error);
      },
    );
  });
}

/** Whether the owner can no longer write the row: closed, or unknown to the server. */
function ownerClosed(owner: OwnerStatus): boolean {
  return match(owner)
    .with({ kind: "running" }, () => false)
    .with({ kind: "closed" }, { kind: "unknown" }, () => true)
    .exhaustive();
}
