import { err, ok, type Result } from "neverthrow";
import { findPageConversation } from "../../agent/conversation/find-page-conversation.js";
import {
  NOT_AUTHORIZED,
  type OwnerQuestions,
  type Question,
  type QuestionAnswerers,
  type QuestionOutcome,
  type WaitingQuestions,
} from "../../agent/question.js";
import type { TransportError } from "../transport-error.js";
import { resolveOwner, type TransportContext } from "./context.js";

/** The questions Cogmo puts to its owner, and their answers, whichever feature asked. */
export interface QuestionsNamespace {
  /**
   * `code` is the tapped button's, `handle` is who tapped it, and
   * `platformAddress` the chat they did it in, null on a page. An unknown
   * sender is refused before the code is read.
   */
  answer(code: string, handle: string, platformAddress: string | null): Promise<QuestionOutcome>;
  /**
   * What waits for an answer in the sender's own private conversation; with
   * null, what waits for the installation's owner.
   */
  waiting(
    handle: string,
    conversationId: string | null,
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
    /** The installation's owner, whom `ownerWaiting` asks. */
    defaultUserId: string;
    ownerWaiting: readonly OwnerQuestions[];
  },
): QuestionsNamespace {
  const { channelId, runInTx, transportStore, agentStore, answerers, waiting, ownerWaiting } = deps;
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
      if (conversationId === null) {
        const owner = await runInTx((tx) => resolveOwner(deps, tx, handle));
        if (owner.isErr()) return err(owner.error);
        return ok((await Promise.all(ownerWaiting.map((read) => read()))).flat());
      }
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
