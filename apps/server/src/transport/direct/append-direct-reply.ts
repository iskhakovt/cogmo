import { match } from "ts-pattern";
import type { DirectReplyAppend, NewDirectReply } from "../store/index.js";
import type { DirectAppendQueue } from "./append-queue.js";
import { parseClientAddress } from "./client-address.js";
import type { DirectFeedStore } from "./feed-store.js";
import type { DirectReplySignal } from "./reply-signal.js";

export interface AppendDirectReplyDeps {
  /** The feed writes' only way to the database, which keeps text and addresses out of their errors. */
  feed: Pick<DirectFeedStore, "append">;
  appendQueue: Pick<DirectAppendQueue, "run">;
  signal: Pick<DirectReplySignal, "notify">;
}

/**
 * Append `entry` behind the client's earlier appends in this process, then
 * wake its polls when it landed.
 */
export async function appendDirectReply(
  deps: AppendDirectReplyDeps,
  entry: NewDirectReply,
): Promise<DirectReplyAppend> {
  const appended = await deps.appendQueue.run(entry.clientId, () => deps.feed.append(entry));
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
