/**
 * One terminal turn's stray generated objects (design/turn-workflow.md →
 * Generated objects): the objects under the turn's prefix that no settled
 * call accounts for. A terminal turn never reopens and a call settles only in
 * an open turn, so the settled calls read here are final and nothing deleted
 * can become a result's object afterwards.
 */

import type { Transactor } from "../../../db/index.js";
import { logger } from "../../../logger.js";
import type { AttachmentStore } from "../../../transport/attachment-store.js";
import { strayObjects, turnObjectPrefix } from "../../generated-objects.js";
import type { TurnRetentionStore } from "../../store/index.js";
import { errorName } from "../send-turn-control.js";

const log = logger.child({ component: "agent.turn-retention" });

export interface SweepTurnObjectsDeps {
  runInTx: Transactor;
  turnRetentionStore: Pick<TurnRetentionStore, "listSettledToolCalls">;
  attachments: Pick<AttachmentStore, "list" | "delete">;
}

/**
 * Deletes the turn's stray objects. `done` once every one is gone; a failed
 * listing, or a delete that failed after the others were tried, is logged by
 * its error's class and leaves the turn to the next run, as does `signal`
 * aborting.
 */
export async function sweepTurnObjects(
  deps: SweepTurnObjectsDeps,
  args: { turnId: string; signal: AbortSignal },
): Promise<{ done: boolean; deleted: number }> {
  const { turnId, signal } = args;
  const settled = await deps.runInTx((tx) =>
    deps.turnRetentionStore.listSettledToolCalls(tx, turnId),
  );
  const failed = (operation: "list" | "delete", error: unknown) =>
    log.warn(
      { turnId, operation, errorClass: errorName(error) },
      "a turn's generated objects were not swept; its rows are kept",
    );
  let paths: ReadonlyArray<string>;
  try {
    paths = await deps.attachments.list(turnObjectPrefix(turnId), { signal });
  } catch (error) {
    failed("list", error);
    return { done: false, deleted: 0 };
  }
  let deleted = 0;
  let done = true;
  for (const path of strayObjects(turnId, paths, settled)) {
    if (signal.aborted) return { done: false, deleted };
    try {
      await deps.attachments.delete(path, { signal });
      deleted += 1;
    } catch (error) {
      failed("delete", error);
      done = false;
    }
  }
  return { done, deleted };
}
