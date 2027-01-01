/**
 * Tell each user once which of their stored pipelines have stages the tool
 * rules narrowed (design/pipelines.md → Safety): the ones the migration marked
 * `owed`. They are marked `sent` before the send and `owed` again once no chat
 * took it, so a crash in between never tells them twice, and a user no chat
 * reaches is told at a later start.
 */

import * as R from "remeda";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { ChannelActions } from "../../transport/channel-actions.js";
import {
  findReachableChats,
  type ReachableChatsDeps,
} from "../../transport/sessions/reachable-chats.js";
import type { IsSomeoneThere } from "../../transport/someone-there.js";
import type { ReachableChannel } from "../../transport/store/index.js";
import type { AgentStore } from "../store/index.js";
import { DEFAULT_STAGE_TOOLS, stageToolPatterns } from "./stage-tool-list.js";
import type { PipelineDefinitionRow, PipelineStore } from "./store/index.js";

export interface TellNarrowedStagesDeps {
  runInTx: Transactor;
  store: Pick<PipelineStore, "listOwedToolNotices" | "moveToolNotices">;
  agentStore: Pick<AgentStore, "listProfiles">;
  transportStore: ReachableChatsDeps["transportStore"];
  isSomeoneThere: IsSomeoneThere;
  channelActions: ChannelActions;
}

export async function tellNarrowedStages(deps: TellNarrowedStagesDeps): Promise<void> {
  const owed = await deps.runInTx((tx) => deps.store.listOwedToolNotices(tx));
  for (const [userId, rows] of Object.entries(R.groupBy(owed, R.prop("userId")))) {
    const chats = await privateChatsOf(deps, userId);
    if (chats.length === 0) {
      warnUntold(userId, rows);
      continue;
    }
    const ids = rows.map(({ id }) => id);
    const moved = await deps.runInTx((tx) => deps.store.moveToolNotices(tx, ids, "sent"));
    const claimed = rows.filter(({ id }) => moved.includes(id));
    if (claimed.length === 0) continue;
    if (!(await postToOneChat(deps, chats, narrowedStagesNotice(claimed)))) {
      await deps.runInTx((tx) => deps.store.moveToolNotices(tx, moved, "owed"));
      warnUntold(userId, claimed);
    }
  }
}

function warnUntold(userId: string, rows: ReadonlyArray<PipelineDefinitionRow>): void {
  logger.warn(
    { userId, definitionIds: rows.map(({ id }) => id) },
    "pipelines with fewer stage tools than before; no chat could be told, trying again at the next start",
  );
}

/** Post to the first chat that takes it, or may have: another could then be told twice. */
async function postToOneChat(
  deps: TellNarrowedStagesDeps,
  chats: ReadonlyArray<ReachableChannel>,
  text: string,
): Promise<boolean> {
  for (const { channelId, platformAddress } of chats) {
    const result = await deps.channelActions.perform(channelId, {
      kind: "post_notice",
      platformAddress,
      text,
    });
    if (result.kind === "performed" && result.outcome !== "post_failed") return true;
  }
  return false;
}

/** The user's private chats, the one opened last first. */
function privateChatsOf(
  deps: TellNarrowedStagesDeps,
  userId: string,
): Promise<ReadonlyArray<ReachableChannel>> {
  return deps.runInTx(async (tx) => {
    const chats: ReachableChannel[] = [];
    // A chat is in reach of the profile it is on.
    for (const profile of await deps.agentStore.listProfiles(tx, userId)) {
      chats.push(...(await findReachableChats(deps, tx, { userId, profileId: profile.id })));
    }
    return R.pipe(
      chats,
      R.filter(deps.isSomeoneThere),
      R.uniqueBy((chat) => `${chat.channelId}:${chat.platformAddress}`),
      R.sortBy([(chat) => chat.current?.openedAt.getTime() ?? 0, "desc"]),
    );
  });
}

/** What the user reads: every stage a rule narrowed, and how to give it a tool back. */
export function narrowedStagesNotice(
  rows: ReadonlyArray<Pick<PipelineDefinitionRow, "name" | "version" | "compiled">>,
): string {
  const pipelines = rows.flatMap(({ name, version, compiled }) => [
    `• ${name}, version ${version}`,
    ...compiled.stages.flatMap(({ id, kind, tools }) => {
      if (kind !== "agentic") return [];
      if (tools === undefined) return [`   ${id}: has no tool list, so it can only read`];
      const patterns = stageToolPatterns(tools);
      return patterns.length === 0
        ? []
        : [`   ${id}: ${patterns.join(", ")} no longer covers tools from tool servers, or skills`];
    }),
  ]);
  return [
    "A pipeline's stage now gets only the tools it names. That leaves these pipelines with fewer tools:",
    ...pipelines,
    "",
    `Without a tool list, a stage has ${DEFAULT_STAGE_TOOLS.join(", ")}. To give one more, ask me to define the pipeline again and say which tools the stage needs.`,
  ].join("\n");
}
