import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { loggableDbError } from "../../db/pg-errors.js";
import type { DirectReplyAppend, NewDirectReply, TransportStore } from "../store/index.js";
import type { DirectAppendQueue } from "./append-queue.js";
import { parseClientAddress } from "./client-address.js";
import type { DirectReplySignal } from "./reply-signal.js";

export interface AppendDirectReplyDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "appendDirectReply">;
  appendQueue: Pick<DirectAppendQueue, "run">;
  signal: Pick<DirectReplySignal, "notify">;
}

/**
 * Append `entry` behind the client's earlier appends in this process, then
 * wake its polls when it landed. A failed write throws an error that names
 * only the statement's failure: Drizzle's own quotes the entry's text and
 * address, which no log line or step result may carry.
 */
export async function appendDirectReply(
  deps: AppendDirectReplyDeps,
  entry: NewDirectReply,
): Promise<DirectReplyAppend> {
  const appended = await deps.appendQueue
    .run(entry.clientId, () =>
      deps.runInTx((tx) => deps.transportStore.appendDirectReply(tx, entry)),
    )
    .catch((error: unknown) => {
      throw new Error("direct feed write failed", { cause: loggableDbError(error) });
    });
  match(appended)
    // After the commit, so a woken poll's read sees the entry.
    .with({ kind: "appended" }, () => deps.signal.notify(entry.clientId))
    .with({ kind: "exists" }, { kind: "revoked" }, { kind: "no_client" }, () => undefined)
    .exhaustive();
  return appended;
}

/** The client whose session `platformAddress` is; only a bug writes a feed entry elsewhere. */
export function feedClientOf(platformAddress: string): string {
  const client = parseClientAddress(platformAddress);
  if (client === null) throw new Error("a feed entry for a session that is no client's");
  return client.clientId;
}
