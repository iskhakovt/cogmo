/**
 * The operator's discard of a fire nothing claimed (design/scheduling.md →
 * Fires → Unresolved fires): `owed` → `skipped: discarded`, on the fire
 * alone. It locks no task; a discard racing an admission of the same fire
 * loses to whichever commits first, and reads that commit on its retry.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { AgentStore, ScheduledTaskFireSkipReason } from "../store/index.js";

export interface DiscardScheduledFireDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getFire" | "skipFire">;
  clock: () => Date;
}

export type DiscardOutcome =
  | { kind: "discarded" }
  /** Resolved before the discard: nothing written, nothing cancelled. */
  | { kind: "dispatched" }
  | { kind: "skipped"; reason: ScheduledTaskFireSkipReason }
  | { kind: "not_found" };

export async function discardScheduledFire(
  deps: DiscardScheduledFireDeps,
  args: { fireId: string },
): Promise<DiscardOutcome> {
  return deps.runInTx(async (tx): Promise<DiscardOutcome> => {
    const fire = await deps.agentStore.getFire(tx, args.fireId);
    if (fire === undefined) return { kind: "not_found" };
    return match(fire)
      .with({ status: "dispatched" }, (): DiscardOutcome => ({ kind: "dispatched" }))
      .with(
        { status: "skipped" },
        ({ skipReason }): DiscardOutcome => ({
          kind: "skipped",
          reason: skipReason,
        }),
      )
      .with({ status: "owed" }, async ({ id }): Promise<DiscardOutcome> => {
        const written = await deps.agentStore.skipFire(tx, id, {
          reason: "discarded",
          resolvedAt: deps.clock(),
        });
        // An admission or sweep that commits after this snapshot raises 40001
        // on the write, so a fire read as owed is written.
        return match(written)
          .with({ kind: "transitioned" }, (): DiscardOutcome => ({ kind: "discarded" }))
          .with({ kind: "stale" }, () => {
            throw new Error(`fire ${id}: read as owed, written as not`);
          })
          .exhaustive();
      })
      .exhaustive();
  });
}
