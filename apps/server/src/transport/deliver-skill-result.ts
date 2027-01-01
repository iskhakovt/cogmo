/**
 * Send a scheduled run's result to its user (design/skills-runs.md → Scheduled
 * results): a notice, one per run, placed in the conversation the user is in.
 */

import { match } from "ts-pattern";
import type { NoticeIdentity, NoticeOutcome } from "../agent/store/index.js";
import type { Transactor } from "../db/index.js";
import type { SkillRunner } from "../skills/runner.js";
import { skillResultMessage } from "../skills/skill-result-message.js";
import type { ChannelActions } from "./channel-actions.js";
import { performOnSessions, type SessionAction } from "./perform-on-sessions.js";
import {
  findNotice,
  giveUpNotice,
  type NoticeVerdict,
  type Placement,
  type SendNoticeDeps,
  sendNotice,
} from "./send-notice.js";
import {
  type DestinationDeps,
  holdDestination,
  landingConversation,
  readDestination,
} from "./sessions/last-chat.js";
import type { TransportStore } from "./store/index.js";
import type { ChannelAction } from "./types.js";

type PostSkillResult = Extract<ChannelAction, { kind: "post_skill_result" }>;

export interface DeliverSkillResultDeps extends DestinationDeps {
  runInTx: Transactor;
  agentStore: DestinationDeps["agentStore"] & SendNoticeDeps["agentStore"];
  transportStore: DestinationDeps["transportStore"] &
    Pick<TransportStore, "getActiveSessionsForConversation">;
  skillRunner: Pick<SkillRunner, "loadRunResult">;
  channelActions: ChannelActions;
  /** Wall clock, sampled after the destination's reads. */
  clock: () => Date;
}

/** The result of run `runId`, as a notice. */
export function skillResultNotice(runId: string): NoticeIdentity {
  return { kind: "skill_result", key: `skill-result:${runId}` };
}

export async function deliverSkillResult(
  deps: DeliverSkillResultDeps,
  { runId }: { runId: string },
): Promise<NoticeVerdict> {
  const identity = skillResultNotice(runId);
  const found = await findNotice(deps, identity);
  if (found !== undefined) return found;

  const result = await deps.skillRunner.loadRunResult(runId);
  return sendNotice(deps, identity, async (tx): Promise<Placement | "again"> => {
    const destination = (await readDestination(tx, deps, result))(deps.clock());
    return match(destination)
      .with(
        { kind: "none" },
        (): Placement => ({
          notice: { status: "skipped", reason: "no_reachable_channel" },
        }),
      )
      .with(
        { kind: "reuse" },
        { kind: "rotate" },
        async (landing): Promise<Placement | "again"> => {
          if ((await holdDestination(tx, deps, result, landing)) === "tab_closed") return "again";
          const conversationId = await landingConversation(tx, deps, result, landing);
          const { profileId, skillName, text } = result;
          return {
            notice: {
              status: "sending",
              conversationId,
              profileId,
              subject: skillName,
              text,
            },
            send: async ({ id }) => {
              const posts = await performOnSessions(deps, {
                conversationId,
                actionFor: (platformAddress): PostSkillResult => ({
                  kind: "post_skill_result",
                  platformAddress,
                  messageId: id,
                  conversationId,
                  text: skillResultMessage(result),
                }),
                ids: { runId },
              });
              return outcomeOf(posts, landing.chats.length === 0);
            },
          };
        },
      )
      .exhaustive();
  });
}

/** Record how a delivery that will not be tried again ended. */
export function settleSkillResult(
  deps: SendNoticeDeps,
  { runId }: { runId: string },
): Promise<NoticeVerdict> {
  return giveUpNotice(deps, skillResultNotice(runId));
}

/**
 * `sent` once one chat has it. With every Web UI tab closed there may be no
 * session to post to, and the conversation's history is what shows it.
 */
function outcomeOf(
  posts: ReadonlyArray<SessionAction<PostSkillResult>>,
  historyOnly: boolean,
): NoticeOutcome {
  const performed = posts.flatMap(({ result }) =>
    result.kind === "performed" ? [result.outcome] : [],
  );
  if (historyOnly || performed.includes("posted")) return { status: "sent" };
  return {
    status: "failed",
    reason: performed.length === 0 ? "no_open_chat" : "post_failed",
  };
}
