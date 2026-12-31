import type { Transaction } from "../../db/index.js";
import type { IsSomeoneThere } from "../someone-there.js";
import type { ReachableChannel, TransportStore } from "../store/index.js";

export interface ReachableChatsDeps {
  transportStore: Pick<TransportStore, "findReachableChannelsForUserProfile">;
  isSomeoneThere: IsSomeoneThere;
}

/**
 * The chats that reach the user on the profile. Web UI tabs, open and closed,
 * are among them only when someone is there at no other chat: a tab shows the
 * conversation its user chose (design/transport/sessions.md → Reachability
 * Lookups).
 */
export async function findReachableChats(
  deps: ReachableChatsDeps,
  tx: Transaction,
  { userId, profileId }: { userId: string; profileId: string },
): Promise<ReadonlyArray<ReachableChannel>> {
  const reachable = await deps.transportStore.findReachableChannelsForUserProfile(
    tx,
    userId,
    profileId,
  );
  const notTabs = reachable.filter((chat) => !isTab(chat));
  return notTabs.some(deps.isSomeoneThere) ? notTabs : reachable;
}

/** A session that watches its whole conversation, as a Web UI tab's does. */
export function isTab(chat: Pick<ReachableChannel, "receive">): boolean {
  return chat.receive === "all";
}
