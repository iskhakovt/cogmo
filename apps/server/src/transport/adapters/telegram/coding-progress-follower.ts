/**
 * The Telegram channel's `follow_coding_task` (design/coding-delegation.md →
 * Telegram coding progress): one progress renderer per task and chat, which
 * subscribes to the task's stream and renders the row's snapshot. A second
 * follow of the same task and chat answers `following` and adds none.
 */

import type { CodingProgressSnapshot } from "../../../agent/coding/progress-snapshot.js";
import {
  type ProgressBot,
  startCodingProgressSubscriber,
} from "../../../agent/coding/progress-subscriber.js";
import type { CodingStreamingRegistry } from "../../../agent/coding/streaming-registry.js";
import { logger } from "../../../logger.js";

const log = logger.child({ component: "telegram.coding-progress" });

export interface CodingProgressSource {
  registry: Pick<CodingStreamingRegistry, "subscribe">;
  snapshot(taskId: string): Promise<CodingProgressSnapshot | null>;
}

export interface CodingProgressFollower {
  follow(args: { taskId: string; platformAddress: string }): "following" | "follow_failed";
}

export function createCodingProgressFollower(
  source: CodingProgressSource,
  bot: ProgressBot,
): CodingProgressFollower {
  /** `<taskId>:<chatId>` of every renderer this process started. */
  const following = new Set<string>();
  return {
    follow({ taskId, platformAddress }) {
      const chatId = Number(platformAddress);
      if (!Number.isSafeInteger(chatId)) {
        log.warn({ taskId }, "coding progress follow: not a chat id");
        return "follow_failed";
      }
      const key = `${taskId}:${chatId}`;
      if (following.has(key)) return "following";
      following.add(key);
      startCodingProgressSubscriber({
        taskId,
        chatId,
        snapshot: () => source.snapshot(taskId),
        bot,
        registry: source.registry,
      });
      return "following";
    },
  };
}
