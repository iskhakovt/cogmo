import { err, ok, type Result } from "neverthrow";
import { findPageConversation } from "../../agent/conversation/find-page-conversation.js";
import {
  NOT_AUTHORIZED,
  type Question,
  type QuestionAnswerers,
  type QuestionOutcome,
  type WaitingQuestions,
} from "../../agent/question.js";
import type { TransportError } from "../transport-error.js";
import type { TransportContext } from "./context.js";

/** The questions Cogmo puts to its owner, and their answers, whichever feature asked. */
export interface QuestionsNamespace {
  /**
   * `code` is the tapped button's, `handle` is who tapped it, and
   * `platformAddress` the chat they did it in, null on a page. An unknown
   * sender is refused before the code is read.
   */
  answer(code: string, handle: string, platformAddress: string | null): Promise<QuestionOutcome>;
  /** What waits for an answer in the sender's own private conversation. */
  waiting(
    handle: string,
    conversationId: string,
  ): Promise<Result<readonly Question[], TransportError>>;
}

/** A code no feature reads: it says so and decides nothing. */
const OUT_OF_DATE: QuestionOutcome = {
  toast: "This button is out of date, and nothing was done. Ask here for a new one.",
  question: { kind: "keep" },
};

export function createQuestions(
  deps: TransportContext & {
    answerers: QuestionAnswerers;
    waiting: readonly WaitingQuestions[];
  },
): QuestionsNamespace {
  const { channelId, runInTx, transportStore, agentStore, answerers, waiting } = deps;
  return {
    async answer(code, handle, platformAddress) {
      const { tapper, session } = await runInTx(async (tx) => ({
        tapper: await transportStore.resolveIdentity(tx, channelId, handle),
        session:
          platformAddress === null
            ? undefined
            : await transportStore.resolveSession(tx, channelId, platformAddress),
      }));
      if (!tapper) return NOT_AUTHORIZED;
      const answer = answerers.get(code.split(":", 1)[0] ?? "");
      const source = {
        identityId: tapper.identityId,
        conversationId: session?.conversationId ?? null,
      };
      return (await answer?.(code, tapper.userId, source)) ?? OUT_OF_DATE;
    },

    async waiting(handle, conversationId) {
      return runInTx(async (tx) => {
        const user = await transportStore.resolveUser(tx, channelId, handle);
        if (!user) return err({ code: "identity_rejected" as const });
        const conversation = await findPageConversation({ agentStore }, tx, {
          conversationId,
          userId: user.userId,
        });
        if (conversation.isErr()) return err(conversation.error);
        const asked: Question[] = [];
        for (const read of waiting) asked.push(...(await read(tx, conversationId)));
        return ok(asked);
      });
    },
  };
}
