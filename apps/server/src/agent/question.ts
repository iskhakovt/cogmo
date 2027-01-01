import type { Transaction } from "../db/index.js";

/**
 * A question to the owner, and how a tap on its button is answered
 * (design/boundaries.md → step J). The feature that asks writes the words and
 * the buttons, reads its own codes, checks who answers and which version, and
 * says what happened; a channel shows that and knows no feature.
 */

export interface QuestionButton {
  label: string;
  /** What a tap hands back: the feature's prefix and ids, 64 bytes at most, as Telegram allows. */
  code: string;
}

/** A channel shows `text` whole before it offers the buttons, or offers none. */
export interface Question {
  text: string;
  buttons: readonly QuestionButton[];
}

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
    /** Nothing was decided: `asked` is posted, and then `text` takes this message's place. */
    | { kind: "ask"; text: string; asked: Question }
  >;
}

/** Answers one of a feature's codes for `userId`; null for a code it can't read. */
export type AnswerQuestion = (code: string, userId: string) => Promise<QuestionOutcome | null>;

/**
 * Where a feature's answers come from. A `chat` shows its message to whoever
 * it was posted to. A `page` answers only what it lists, in a conversation
 * `findPageConversation` finds.
 */
export type AnsweredFrom = "chat" | "page";

/** Who reads a code, by its prefix up to the first colon. */
export type QuestionAnswerers = ReadonlyMap<string, AnswerQuestion>;

/**
 * What a feature still waits for an answer to in a conversation, read from the
 * rows that wait, as it would ask it now. The caller has checked whose
 * conversation it is.
 */
export type WaitingQuestions = (
  tx: Transaction,
  conversationId: string,
) => Promise<readonly Question[]>;

/** Someone without the right to answer: the buttons stay for whoever has it. */
export const NOT_AUTHORIZED: QuestionOutcome = {
  toast: "You're not authorized on this bot.",
  question: { kind: "keep" },
};
