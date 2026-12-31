/**
 * Post a notice of Cogmo's own to one of a user's private chats, for news no
 * conversation asked for.
 */

import * as R from "remeda";
import type { AgentStore } from "../agent/store/index.js";
import type { Transactor } from "../db/index.js";
import type { ChannelActions } from "./channel-actions.js";
import { hasReader, type ReachableChannel, type TransportStore } from "./store/index.js";

export interface PostNoticeToUserDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listProfiles">;
  transportStore: Pick<TransportStore, "findReachableChannelsForUserProfile">;
  channelActions: ChannelActions;
}

/** To the chat opened last, or the next one that takes it. False when none does. */
export async function postNoticeToUser(
  deps: PostNoticeToUserDeps,
  userId: string,
  text: string,
): Promise<boolean> {
  for (const { channelId, platformAddress } of await privateChatsOf(deps, userId)) {
    const result = await deps.channelActions.perform(channelId, {
      kind: "post_notice",
      platformAddress,
      text,
    });
    if (result.kind === "performed" && result.outcome === "posted") return true;
  }
  return false;
}

function privateChatsOf(
  deps: PostNoticeToUserDeps,
  userId: string,
): Promise<ReadonlyArray<ReachableChannel>> {
  return deps.runInTx(async (tx) => {
    const chats: ReachableChannel[] = [];
    // A chat is in reach of the profile it is on.
    for (const profile of await deps.agentStore.listProfiles(tx, userId)) {
      chats.push(
        ...(await deps.transportStore.findReachableChannelsForUserProfile(tx, userId, profile.id)),
      );
    }
    return R.pipe(
      chats,
      R.filter(hasReader),
      R.uniqueBy((chat) => `${chat.channelId}:${chat.platformAddress}`),
      R.sortBy([(chat) => chat.current?.openedAt.getTime() ?? 0, "desc"]),
    );
  });
}
