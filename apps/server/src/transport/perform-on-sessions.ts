import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { ChannelActionResult, ChannelActions } from "./channel-actions.js";
import type { TransportStore } from "./store/index.js";
import type { ChannelAction } from "./types.js";

export interface PerformOnSessionsDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "getActiveSessionsForConversation">;
  channelActions: ChannelActions;
}

/** One session's action: its channel, and that channel's verdict. */
export interface SessionAction<A extends ChannelAction> {
  channelId: string;
  result: ChannelActionResult<A["kind"]>;
}

/**
 * Perform an action on every active session of a conversation, all at once,
 * so a send that hangs holds up no other chat. The verdicts come in the
 * sessions' order. A session whose channel can't perform it leaves a log line
 * with `ids`.
 */
export async function performOnSessions<A extends ChannelAction>(
  deps: PerformOnSessionsDeps,
  args: {
    conversationId: string;
    actionFor: (platformAddress: string) => A;
    /** What the log line names the action's subject by; ids only. */
    ids: Readonly<Record<string, string>>;
  },
): Promise<SessionAction<A>[]> {
  const sessions = await deps.runInTx((tx) =>
    deps.transportStore.getActiveSessionsForConversation(tx, args.conversationId),
  );
  return Promise.all(
    sessions.map(async ({ channelId, platformAddress }) => {
      const action = args.actionFor(platformAddress);
      const result = await deps.channelActions.perform(channelId, action);
      match<ChannelActionResult<ChannelAction["kind"]>>(result)
        .with({ kind: "performed" }, () => undefined)
        .with({ kind: "unsupported" }, { kind: "no_channel" }, ({ kind }) =>
          logger.info(
            { ...args.ids, channelId, action: action.kind, result: kind },
            "channel action not performed",
          ),
        )
        .exhaustive();
      return { channelId, result };
    }),
  );
}
