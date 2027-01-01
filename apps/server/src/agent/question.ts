/**
 * How a tap on a question's button is answered (design/boundaries.md → step J).
 * The feature that asked reads its own codes, checks who answers and which
 * version, and says what happened; a channel shows that and knows no feature.
 */

/** What an answer did, as the channel shows it where the question stands. */
export interface QuestionOutcome {
  /** Shown to the tapper alone. */
  readonly toast: string;
  readonly question: Readonly<
    /** Still open, or not the tapper's: the message and its buttons stay. */
    | { kind: "keep" }
    /** `text` takes the message's place, and the buttons go. `followUp` is a message after it. */
    | { kind: "replace"; text: string; followUp?: string }
    /** The buttons go, the message stays, and `text` follows it. */
    | { kind: "follow"; text: string }
  >;
}

/** Answers one of a feature's codes for `userId`; null for a code it can't read. */
export type AnswerQuestion = (code: string, userId: string) => Promise<QuestionOutcome | null>;

/** Who reads a code, by its prefix up to the first colon. */
export type QuestionAnswerers = ReadonlyMap<string, AnswerQuestion>;

/** Someone without the right to answer: the buttons stay for whoever has it. */
export const NOT_AUTHORIZED: QuestionOutcome = {
  toast: "You're not authorized on this bot.",
  question: { kind: "keep" },
};
