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

/** Where an answer was given, for a feature that records who decided and from where. */
export interface AnswerSource {
  /** The `user_identities` row that answered. */
  identityId: string;
  /** What the chat's session is on; null without one. */
  conversationId: string | null;
}

/** Answers one of a feature's codes for `userId`; null for a code it can't read. */
export type AnswerQuestion = (
  code: string,
  userId: string,
  source: AnswerSource,
) => Promise<QuestionOutcome | null>;

/**
 * Where a feature's answers come from. A `chat` shows its message to whoever
 * it was posted to. A `page` answers only what it lists: in a conversation,
 * one `findPageConversation` finds.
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

/** The same for what belongs to the whole installation, which only its owner is asked. */
export type OwnerQuestions = () => Promise<readonly Question[]>;

/** Someone without the right to answer: the buttons stay for whoever has it. */
export const NOT_AUTHORIZED: QuestionOutcome = {
  toast: "You're not authorized on this bot.",
  question: { kind: "keep" },
};

/**
 * `answer` for the installation's owner alone, for what belongs to the whole
 * installation (design/transport/identity.md → Allowlist Enforcement).
 */
export function ownerOnly(ownerUserId: string, answer: AnswerQuestion): AnswerQuestion {
  return async (code, userId, source) =>
    userId === ownerUserId
      ? answer(code, userId, source)
      : {
          toast: "Access denied — only the owner of this installation can decide this.",
          question: { kind: "keep" },
        };
}
