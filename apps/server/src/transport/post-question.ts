import type { Question } from "../agent/question.js";
import {
  type PerformOnSessionsDeps,
  performOnSessions,
  type SessionAction,
} from "./perform-on-sessions.js";
import type { ChannelAction } from "./types.js";

type PostQuestion = Extract<ChannelAction, { kind: "post_question" }>;

/** One session's post of a question: its channel, and that channel's verdict. */
export type QuestionPost = SessionAction<PostQuestion>;

/** Ask in every active session of the conversation. */
export function postQuestion(
  deps: PerformOnSessionsDeps,
  args: {
    conversationId: string;
    question: Question;
    /** Whether its feature lists it in `WaitingQuestions` until it is answered. */
    listed: boolean;
    /** What the log line names the question's subject by; ids only. */
    ids: Readonly<Record<string, string>>;
  },
): Promise<QuestionPost[]> {
  return performOnSessions(deps, {
    conversationId: args.conversationId,
    actionFor: (platformAddress): PostQuestion => ({
      kind: "post_question",
      platformAddress,
      listedIn: args.listed ? args.conversationId : null,
      question: args.question,
    }),
    ids: args.ids,
  });
}

/** `posted` once one chat has the question, `no_channel` where none can show one. */
export function questionReached(
  posts: readonly QuestionPost[],
): "posted" | "no_channel" | "post_failed" {
  const outcomes = posts.flatMap(({ result }) =>
    result.kind === "performed" ? [result.outcome] : [],
  );
  if (outcomes.includes("posted")) return "posted";
  return outcomes.length === 0 ? "no_channel" : "post_failed";
}
