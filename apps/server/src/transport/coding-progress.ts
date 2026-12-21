/**
 * `coding-progress` (design/coding-delegation.md → Telegram coding
 * progress): on `coding/task/start`, follow the task's progress in every
 * active session on its conversation, as a `follow_coding_task` action of the
 * session's channel (design/transport/adapters.md → Channel actions). A
 * channel that isn't running, or doesn't follow coding tasks, gets no
 * progress. The goal and the plan reach the adapter through its own loader,
 * never through history.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import type { ChannelActionResult, ChannelActions } from "./channel-actions.js";
import type { TransportStore } from "./store/index.js";

const log = logger.child({ component: "transport.coding-progress" });

export const codingProgressFunction: RegisteredFunction = defineFunction({
  id: "coding-progress",
  trigger: "coding/task/start",
  workflowType: "codingProgressWorkflow",
});

/** One session's follow: its channel, and that channel's verdict. */
export interface CodingProgressFollow {
  channelId: string;
  verdict: ChannelActionResult<"follow_coding_task">;
}

export interface CodingProgressActivities {
  followCodingTask(args: { taskId: string }): Promise<CodingProgressFollow[]>;
}

export interface CodingProgressDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "getActiveSessionsForConversation">;
  channelActions: ChannelActions;
  /** The task's conversation, or null when it has none or the task is gone. */
  taskConversation(taskId: string): Promise<string | null>;
}

export function createCodingProgressActivities(deps: CodingProgressDeps): CodingProgressActivities {
  return {
    /** Idempotent per task and chat: the adapter keeps one follower for each. */
    async followCodingTask({ taskId }) {
      const conversationId = await deps.taskConversation(taskId);
      if (conversationId === null) return [];
      const sessions = await deps.runInTx((tx) =>
        deps.transportStore.getActiveSessionsForConversation(tx, conversationId),
      );
      const follows: CodingProgressFollow[] = [];
      for (const { channelId, platformAddress } of sessions) {
        const verdict = await deps.channelActions.perform(channelId, {
          kind: "follow_coding_task",
          platformAddress,
          taskId,
        });
        match(verdict)
          .with({ kind: "performed" }, () => undefined)
          .with({ kind: "unsupported" }, { kind: "no_channel" }, ({ kind }) =>
            log.info({ taskId, channelId, verdict: kind }, "coding progress not followed"),
          )
          .exhaustive();
        follows.push({ channelId, verdict });
      }
      return follows;
    },
  };
}
