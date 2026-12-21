import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { AttachmentStore } from "../attachment-store.js";
import type { ExpiredDirectReply, TransportStore } from "../store/index.js";

const log = logger.child({ component: "transport.direct-reply-sweep" });

/** Entries listed per pass of the sweep's loop. */
const SWEEP_BATCH_SIZE = 100;

export interface SweepDirectRepliesDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "listExpiredDirectReplies" | "deleteDirectReply">;
  attachments: Pick<AttachmentStore, "delete">;
}

/**
 * What one sweep did: the entries it deleted, the voice objects among them,
 * and the entries it kept because their object's delete failed. Counts only.
 */
export interface DirectReplySweep {
  deleted: number;
  voiceObjects: number;
  failed: number;
}

/**
 * Delete every feed entry created before `now` less the retention
 * (design/transport/direct-ingress.md → Replies → Retention), oldest first:
 * for each, its voice object (a missing one is done), then the row by id, so
 * a sweep that dies between the two leaves a row whose next run finishes it.
 * An entry whose object's delete fails is kept and counted `failed`, and the
 * sweep goes on past it, so one undeletable object holds back no other row;
 * the next run tries it again. Objects go only through the rows that name
 * them; images stay, since the transcript owns them. Stops between entries
 * once `signal` aborts.
 */
export async function sweepDirectReplies(
  deps: SweepDirectRepliesDeps,
  args: { now: Date; retentionMs: number; signal: AbortSignal },
): Promise<DirectReplySweep> {
  const createdBefore = new Date(args.now.getTime() - args.retentionMs);
  const sweep: DirectReplySweep = { deleted: 0, voiceObjects: 0, failed: 0 };
  let afterId: string | null = null;
  for (;;) {
    const listedAfter: string | null = afterId;
    const expired: ReadonlyArray<ExpiredDirectReply> = await deps.runInTx((tx) =>
      deps.transportStore.listExpiredDirectReplies(tx, {
        createdBefore,
        afterId: listedAfter,
        limit: SWEEP_BATCH_SIZE,
      }),
    );
    for (const entry of expired) {
      if (args.signal.aborted) return sweep;
      afterId = entry.id;
      if (entry.voice !== null) {
        if (!(await deleteObject(deps, entry.voice.key))) {
          sweep.failed += 1;
          continue;
        }
        sweep.voiceObjects += 1;
      }
      if (await deps.runInTx((tx) => deps.transportStore.deleteDirectReply(tx, entry.id))) {
        sweep.deleted += 1;
      }
    }
    if (expired.length < SWEEP_BATCH_SIZE) return sweep;
  }
}

/** Whether the object went: a failure the bucket answered, or none, is the next run's to retry. */
async function deleteObject(deps: SweepDirectRepliesDeps, key: string): Promise<boolean> {
  try {
    await deps.attachments.delete(key);
    return true;
  } catch (error) {
    log.warn({ err: error, key }, "a direct feed clip's delete failed; its entry is kept");
    return false;
  }
}
