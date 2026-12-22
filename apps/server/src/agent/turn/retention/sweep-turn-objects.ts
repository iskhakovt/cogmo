/**
 * One terminal turn's stray generated objects (design/turn-workflow.md →
 * Generated objects): the objects under the turn's prefix that no settled
 * call accounts for. The settled calls are read with the turn's conditions
 * and its tool rows in one snapshot. A terminal turn never reopens, a call
 * settles only in an open turn, and a turn's tool rows are only ever deleted
 * together, so what that snapshot holds is complete and final: another sweep
 * deleting the rows afterwards changes nothing about which objects are stray.
 * Rows deleted before it make the turn `gone`, and no object is touched.
 */

import { match, P } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import { logger } from "../../../logger.js";
import type { AttachmentStore } from "../../../transport/attachment-store.js";
import { strayObjects, turnObjectPrefix } from "../../generated-objects.js";
import type { SettledToolCallsRead, SweepCutoffs, TurnRetentionStore } from "../../store/index.js";
import { errorName } from "../send-turn-control.js";

const log = logger.child({ component: "agent.turn-retention" });

export interface SweepTurnObjectsDeps {
  runInTx: Transactor;
  turnRetentionStore: Pick<TurnRetentionStore, "readSettledToolCalls">;
  attachments: Pick<AttachmentStore, "list" | "delete">;
}

/**
 * How one turn's objects went, with how many were deleted: every stray gone
 * (`swept`); the read, the listing or a delete failed, or `timeoutMs` passed
 * (`failed`, its rows then kept for the next run); the run's signal aborted;
 * or the turn has no rows left to say which objects to keep (`gone`).
 */
export type TurnObjectsSweep =
  | { kind: "swept"; deleted: number }
  | { kind: "failed"; deleted: number }
  | { kind: "aborted"; deleted: number }
  | { kind: "gone" };

/**
 * Deletes the turn's stray objects, going on past a failed delete. A failure
 * is logged by its error's class.
 */
export async function sweepTurnObjects(
  deps: SweepTurnObjectsDeps,
  args: SweepCutoffs & { turnId: string; signal: AbortSignal; timeoutMs: number },
): Promise<TurnObjectsSweep> {
  const { turnId, createdBefore, toolRowsBefore } = args;
  const timeout = AbortSignal.timeout(args.timeoutMs);
  const signal = AbortSignal.any([args.signal, timeout]);
  let deleted = 0;
  const report = (operation: "read" | "list" | "delete", errorClass: string) =>
    log.warn(
      { turnId, operation, errorClass },
      "a turn's generated objects were not swept; its rows are kept",
    );
  /** Ends the turn: a failure of its own, unless the run was aborted. */
  const stop = (...failure: Parameters<typeof report>): TurnObjectsSweep => {
    if (args.signal.aborted) return { kind: "aborted", deleted };
    report(...failure);
    return { kind: "failed", deleted };
  };

  let read: SettledToolCallsRead;
  try {
    read = await deps.runInTx((tx) =>
      deps.turnRetentionStore.readSettledToolCalls(tx, { turnId, createdBefore, toolRowsBefore }),
    );
  } catch (error) {
    // A row its schema refuses is this turn's alone; the other turns go on.
    return stop("read", errorName(error));
  }
  const settled = match(read)
    .with({ kind: "present" }, (present) => present.settled)
    .with({ kind: "gone" }, () => null)
    .exhaustive();
  if (settled === null) return { kind: "gone" };

  const listed = await deps.attachments.list(turnObjectPrefix(turnId), { signal });
  if (listed.isErr()) {
    return stop(
      "list",
      match(listed.error)
        .with({ kind: "request_failed" }, ({ cause }) => errorName(cause))
        .with({ kind: P.union("cut_short", "undecodable_key") }, ({ kind }) => kind)
        .exhaustive(),
    );
  }

  let undeleted = 0;
  for (const path of strayObjects(turnId, listed.value, settled)) {
    if (signal.aborted) return stop("delete", errorName(signal.reason));
    try {
      await deps.attachments.delete(path, { signal });
      deleted += 1;
    } catch (error) {
      if (signal.aborted) return stop("delete", errorName(error));
      report("delete", errorName(error));
      undeleted += 1;
    }
  }
  return { kind: undeleted === 0 ? "swept" : "failed", deleted };
}
