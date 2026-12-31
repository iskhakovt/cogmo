/**
 * Tell each user once which of their stored pipelines have stages the tool
 * rules narrowed (design/pipelines.md → Safety): the ones the migration marked
 * `owed`. A crash between the send and the mark tells them twice; a user no
 * chat reaches is told at a later start.
 */

import * as R from "remeda";
import { logger } from "../../logger.js";
import {
  type PostNoticeToUserDeps,
  postNoticeToUser,
} from "../../transport/post-notice-to-user.js";
import { DEFAULT_STAGE_TOOLS, stageToolPatterns } from "./stage-tool-list.js";
import type { PipelineDefinitionRow, PipelineStore } from "./store/index.js";

export interface TellNarrowedStagesDeps extends PostNoticeToUserDeps {
  store: Pick<PipelineStore, "listOwedToolNotices" | "markToolNoticesSent">;
}

export async function tellNarrowedStages(deps: TellNarrowedStagesDeps): Promise<void> {
  const owed = await deps.runInTx((tx) => deps.store.listOwedToolNotices(tx));
  for (const [userId, rows] of Object.entries(R.groupBy(owed, R.prop("userId")))) {
    const ids = rows.map(({ id }) => id);
    if (await postNoticeToUser(deps, userId, narrowedStagesNotice(rows))) {
      await deps.runInTx((tx) => deps.store.markToolNoticesSent(tx, ids));
    } else {
      logger.warn(
        { userId, definitionIds: ids },
        "pipelines with fewer stage tools than before; no chat could be told, trying again at the next start",
      );
    }
  }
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
