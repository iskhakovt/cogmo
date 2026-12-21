import type { Transactor } from "../../db/index.js";
import type { AttachmentStore } from "../attachment-store.js";
import type { TransportStore } from "../store/index.js";

/** Entries listed per pass of the sweep's loop. */
const SWEEP_BATCH_SIZE = 100;

export interface SweepDirectRepliesDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "listExpiredDirectReplies" | "deleteDirectReply">;
  attachments: Pick<AttachmentStore, "delete">;
}

/** What one sweep deleted: entries, and the voice objects among them. Counts only. */
export interface DirectReplySweep {
  deleted: number;
  voiceObjects: number;
}

/**
 * Delete every feed entry created before `now` less the retention
 * (design/transport/direct-ingress.md → Replies → Retention), oldest first:
 * for each, its voice object (a missing one is done), then the row by id, so
 * a sweep that dies between the two leaves a row whose next run finishes it.
 * Objects go only through the rows that name them; images stay, since the
 * transcript owns them. Stops between entries once `signal` aborts.
 */
export async function sweepDirectReplies(
  deps: SweepDirectRepliesDeps,
  args: { now: Date; retentionMs: number; signal: AbortSignal },
): Promise<DirectReplySweep> {
  const createdBefore = new Date(args.now.getTime() - args.retentionMs);
  const sweep: DirectReplySweep = { deleted: 0, voiceObjects: 0 };
  for (;;) {
    const expired = await deps.runInTx((tx) =>
      deps.transportStore.listExpiredDirectReplies(tx, {
        createdBefore,
        limit: SWEEP_BATCH_SIZE,
      }),
    );
    for (const entry of expired) {
      if (args.signal.aborted) return sweep;
      if (entry.voice !== null) {
        await deps.attachments.delete(entry.voice.key);
        sweep.voiceObjects += 1;
      }
      if (await deps.runInTx((tx) => deps.transportStore.deleteDirectReply(tx, entry.id))) {
        sweep.deleted += 1;
      }
    }
    if (expired.length < SWEEP_BATCH_SIZE) return sweep;
  }
}
