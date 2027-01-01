import {
  NOT_AUTHORIZED,
  type QuestionAnswerers,
  type QuestionOutcome,
} from "../../agent/question.js";
import type { TransportContext } from "./context.js";

/** Answers to the questions Cogmo put to its owner, whichever feature asked. */
export interface QuestionsNamespace {
  /**
   * `code` is the tapped button's and `handle` is who tapped it. An unknown
   * sender is refused before the code is read.
   */
  answer(code: string, handle: string): Promise<QuestionOutcome>;
}

/** A code no feature reads: it says so and decides nothing. */
const OUT_OF_DATE: QuestionOutcome = {
  toast: "This button is out of date, and nothing was done. Ask here for a new one.",
  question: { kind: "keep" },
};

export function createQuestions(
  deps: Pick<TransportContext, "channelId" | "runInTx" | "transportStore"> & {
    answerers: QuestionAnswerers;
  },
): QuestionsNamespace {
  const { channelId, runInTx, transportStore, answerers } = deps;
  return {
    async answer(code, handle) {
      const tapper = await runInTx((tx) => transportStore.resolveUser(tx, channelId, handle));
      if (!tapper) return NOT_AUTHORIZED;
      const answer = answerers.get(code.split(":", 1)[0] ?? "");
      return (await answer?.(code, tapper.userId)) ?? OUT_OF_DATE;
    },
  };
}
