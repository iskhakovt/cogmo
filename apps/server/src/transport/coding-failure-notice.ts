/**
 * `coding-failure-notice` (design/coding-delegation.md → Skills-repo
 * pre-submit → Announcing): posts a coding task's failure that no run renders
 * to every active session on its conversation, as a `post_coding_failure`
 * action of the session's channel (design/transport/adapters.md → Channel
 * actions). The failure's detail and the pushed branch are read from the task
 * row inside the activity, so neither reaches history.
 */

import { codingFailureNotice } from "../agent/coding/failure-notice.js";
import type { CodingStore } from "../agent/coding/store/index.js";
import type { CodingTaskFailureNoticeData } from "../temporal/events.js";
import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import type { SessionAction } from "./perform-on-sessions.js";
import { type PostNoticeDeps, postNotice } from "./post-notice.js";
import type { ChannelAction } from "./types.js";

export const codingFailureNoticeFunction: RegisteredFunction = defineFunction({
  id: "coding-failure-notice",
  trigger: "coding/task/failure-notice",
  workflowType: "codingFailureNoticeWorkflow",
});

type PostCodingFailure = Extract<ChannelAction, { kind: "post_coding_failure" }>;

/** One session's post: its channel, and that channel's verdict. */
export type CodingFailurePost = SessionAction<PostCodingFailure>;

export interface CodingFailureNoticeActivities {
  postCodingFailureNotice(notice: CodingTaskFailureNoticeData): Promise<CodingFailurePost[]>;
}

export interface CodingFailureNoticeDeps extends PostNoticeDeps {
  codingStore: Pick<CodingStore, "getTask" | "getRepoById">;
}

export function createCodingFailureNoticeActivities(
  deps: CodingFailureNoticeDeps,
): CodingFailureNoticeActivities {
  return {
    async postCodingFailureNotice({ conversationId, taskId, reason }) {
      const { task, repo } = await deps.runInTx(async (tx) => {
        const task = await deps.codingStore.getTask(tx, taskId);
        return { task, repo: task && (await deps.codingStore.getRepoById(tx, task.repoId)) };
      });
      // The announcer read them before it sent the event, and their rows stay.
      if (!task?.worktreeAssignment || !repo) {
        throw new Error(`coding task ${taskId} has no row or no branch to announce`);
      }
      const { identity, text, branch, about } = codingFailureNotice(task, repo, reason);
      return postNotice(deps, identity, {
        conversationId,
        text,
        about,
        actionFor: (platformAddress): PostCodingFailure => ({
          kind: "post_coding_failure",
          platformAddress,
          taskId,
          reason,
          detail: task.failureDetail,
          branch,
        }),
        ids: { taskId },
      });
    },
  };
}
