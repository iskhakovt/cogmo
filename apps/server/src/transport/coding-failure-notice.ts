/**
 * `coding-failure-notice` (design/coding-delegation.md → Skills-repo
 * pre-submit → Announcing): posts a coding task's failure that no run renders
 * to every active session on its conversation, as a `post_coding_failure`
 * action of the session's channel (design/transport/adapters.md → Channel
 * actions). The failure's detail and the pushed branch are read from the task
 * row inside the activity, so neither reaches history. Tried once: a retry
 * could post the notice twice, and the row keeps the reason and the detail.
 */

import { match } from "ts-pattern";
import type { CodingStore } from "../agent/coding/store/index.js";
import type { Transactor } from "../db/index.js";
import type { CodingTaskFailureNoticeData } from "../inngest/events.js";
import { logger } from "../logger.js";
import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import type { ChannelActionResult, ChannelActions } from "./channel-actions.js";
import type { TransportStore } from "./store/index.js";

export const codingFailureNoticeFunction: RegisteredFunction = defineFunction({
  id: "coding-failure-notice",
  trigger: "coding/task/failure-notice",
  workflowType: "codingFailureNoticeWorkflow",
});

/** One session's post: its channel, and that channel's verdict. */
export interface CodingFailurePost {
  channelId: string;
  result: ChannelActionResult<"post_coding_failure">;
}

export interface CodingFailureNoticeActivities {
  postCodingFailureNotice(notice: CodingTaskFailureNoticeData): Promise<CodingFailurePost[]>;
}

export interface CodingFailureNoticeDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "getActiveSessionsForConversation">;
  codingStore: Pick<CodingStore, "getTask">;
  channelActions: ChannelActions;
}

export function createCodingFailureNoticeActivities(
  deps: CodingFailureNoticeDeps,
): CodingFailureNoticeActivities {
  return {
    async postCodingFailureNotice({ conversationId, taskId, reason }) {
      const { sessions, task } = await deps.runInTx(async (tx) => ({
        sessions: await deps.transportStore.getActiveSessionsForConversation(tx, conversationId),
        task: await deps.codingStore.getTask(tx, taskId),
      }));
      // The announcer read both before it sent the event, and task rows stay.
      if (!task?.worktreeAssignment) {
        throw new Error(`coding task ${taskId} has no row or no branch to announce`);
      }
      const { branch } = task.worktreeAssignment;
      // At once, so a send that hangs holds up no other chat.
      return Promise.all(
        sessions.map(async ({ channelId, platformAddress }) => {
          const result = await deps.channelActions.perform(channelId, {
            kind: "post_coding_failure",
            platformAddress,
            taskId,
            reason,
            detail: task.failureDetail,
            branch,
          });
          match(result)
            .with({ kind: "performed" }, () => undefined)
            .with({ kind: "unsupported" }, { kind: "no_channel" }, ({ kind }) =>
              logger.info({ taskId, channelId, result: kind }, "coding failure notice not posted"),
            )
            .exhaustive();
          return { channelId, result };
        }),
      );
    },
  };
}
