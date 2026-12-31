/**
 * Tell each user once which of their stored pipelines have stages the tool
 * rules narrowed (design/pipelines.md → Safety): the ones the migration marked
 * `owed`. A crash between the send and the mark tells them twice; a user no
 * chat reaches is told at a later start.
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
  store: Pick<PipelineStore, "listOwedToolNotices" | "markToolNoticesSent">;
  agentStore: Pick<AgentStore, "listProfiles">;
  transportStore: ReachableChatsDeps["transportStore"];
  isSomeoneThere: IsSomeoneThere;
  channelActions: ChannelActions;
}

export async function tellNarrowedStages(deps: TellNarrowedStagesDeps): Promise<void> {
  const owed = await deps.runInTx((tx) => deps.store.listOwedToolNotices(tx));
  for (const [userId, rows] of Object.entries(R.groupBy(owed, R.prop("userId")))) {
    const ids = rows.map(({ id }) => id);
    if (await postToOneChat(deps, userId, narrowedStagesNotice(rows))) {
      await deps.runInTx((tx) => deps.store.markToolNoticesSent(tx, ids));
    } else {
      logger.warn(
        { userId, definitionIds: ids },
        "pipelines with fewer stage tools than before; no chat could be told, trying again at the next start",
      );
    }
  }
}

/** Post to the user's chat opened last, or the next one that takes it. */
async function postToOneChat(
  deps: TellNarrowedStagesDeps,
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
