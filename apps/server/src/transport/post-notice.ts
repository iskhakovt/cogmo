import type { NoticeIdentity, NoticeOutcome } from "../agent/store/index.js";
import type { ChannelActionResult } from "./channel-actions.js";
import {
  type PerformOnSessionsDeps,
  performOnEach,
  type SessionAction,
  type SessionActionArgs,
} from "./perform-on-sessions.js";
import { type SendNoticeDeps, sendNotice } from "./send-notice.js";
import type { ChannelAction } from "./types.js";

/** The actions that put a notice in a chat. */
export type NoticeAction = Extract<
  ChannelAction,
  {
    kind: "post_notice" | "post_coding_failure" | "post_skill_deploy_outcome" | "post_skill_result";
  }
>;

export type PostNoticeDeps = PerformOnSessionsDeps & SendNoticeDeps;

/**
 * Send a notice to every active session of the conversation it belongs to, as
 * an action of each session's channel. Returns what this call posted: nothing
 * where an earlier one placed the notice.
 */
export async function postNotice<A extends NoticeAction>(
  deps: PostNoticeDeps,
  identity: NoticeIdentity,
  args: SessionActionArgs<A> & { conversationId: string; text: string },
): Promise<SessionAction<A>[]> {
  let posts: SessionAction<A>[] = [];
  await sendNotice(deps, identity, async (tx) => {
    // Read ahead of the claim: a read that fails leaves nothing placed, and is tried again.
    const sessions = await deps.transportStore.getActiveSessionsForConversation(
      tx,
      args.conversationId,
    );
    return {
      kind: "send",
      notice: {
        status: "sending",
        conversationId: args.conversationId,
        text: args.text,
        about: null,
      },
      send: async () => {
        posts = await performOnEach(deps, sessions, args);
        return noticeOutcome(posts.map(({ result }) => result));
      },
    };
  });
  return posts;
}

/** `sent` once one chat has it; lost where one may. */
export function noticeOutcome(
  results: ReadonlyArray<ChannelActionResult<NoticeAction["kind"]>>,
): NoticeOutcome {
  const performed = results.flatMap((result) =>
    result.kind === "performed" ? [result.outcome] : [],
  );
  if (performed.includes("posted")) return { status: "sent" };
  if (performed.includes("post_unknown")) return { status: "failed", reason: "outcome_lost" };
  return {
    status: "failed",
    reason: performed.length === 0 ? "no_open_chat" : "post_failed",
  };
}
