import type { Transactor } from "../../db/index.js";
import type { SkillEgressStore } from "../store/egress.js";

/** How long an ended request stays in `skill_egress`, from when it began (design/skills-egress.md → Egress proxy → Audit). */
export const EGRESS_LOG_RETENTION_DAYS = 30;

/** Rows per transaction, so that a backlog is never one long delete. */
const PURGE_BATCH_SIZE = 1_000;

export interface PurgeEgressLogDeps {
  runInTx: Transactor;
  store: Pick<SkillEgressStore, "deleteExpiredEgress">;
}

/**
 * Delete every ended request past retention, a batch per transaction. An
 * abort of `signal` stops it between batches; what it deleted stays deleted.
 */
export async function purgeEgressLog(
  deps: PurgeEgressLogDeps,
  signal: AbortSignal,
): Promise<{ deleted: number }> {
  let deleted = 0;
  for (;;) {
    signal.throwIfAborted();
    const batch = await deps.runInTx((tx) =>
      deps.store.deleteExpiredEgress(tx, {
        olderThanDays: EGRESS_LOG_RETENTION_DAYS,
        limit: PURGE_BATCH_SIZE,
      }),
    );
    deleted += batch;
    if (batch < PURGE_BATCH_SIZE) return { deleted };
  }
}
