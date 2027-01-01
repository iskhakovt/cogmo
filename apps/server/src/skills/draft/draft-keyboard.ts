import { match } from "ts-pattern";
import type { QuestionButton } from "../../agent/question.js";
import { UUID_PATTERN } from "../../util/uuid.js";

/** The buttons of a skill draft's cards; each names the park its card was posted for. */
export type DraftCardAction = "approve" | "retry" | "abandon";

export interface DraftCardTap {
  draftId: string;
  parkSeq: number;
  action: DraftCardAction;
  /** Whether its card showed all it had to say, however long. */
  whole: boolean;
}

const LABELS: Readonly<Record<DraftCardAction, string>> = {
  approve: "✅ Approve",
  retry: "🔁 Retry",
  abandon: "🗑️ Abandon",
};

/** The buttons for `actions`, of the draft's park `parkSeq`. */
export function draftButtons(
  { draftId, parkSeq }: Pick<DraftCardTap, "draftId" | "parkSeq">,
  actions: readonly DraftCardAction[],
): QuestionButton[] {
  return actions.map((action) => ({
    label: LABELS[action],
    // Telegram caps it at 64 bytes: 7 + 36 + 1 + 7 + 1 leaves the park 12 digits.
    code: `draft2:${draftId}:${action}:${parkSeq}`,
  }));
}

/** `draft:` is a card's of 4.1.0 or before, which cut a long spec to one message. */
const DRAFT_CARD_CODE = new RegExp(
  `^(draft2?):(${UUID_PATTERN}):(approve|retry|abandon):(\\d{1,9})$`,
);

/** Null on malformed input. */
export function parseDraftCardTap(data: string): DraftCardTap | null {
  const [, prefix, draftId, action, parkSeq] = DRAFT_CARD_CODE.exec(data) ?? [];
  if (draftId === undefined || parkSeq === undefined) return null;
  return match(action)
    .returnType<DraftCardTap | null>()
    .with("approve", "retry", "abandon", (known) => ({
      draftId,
      parkSeq: Number(parkSeq),
      action: known,
      whole: prefix === "draft2",
    }))
    .otherwise(() => null);
}
