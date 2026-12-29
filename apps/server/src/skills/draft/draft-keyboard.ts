import { match } from "ts-pattern";
import { UUID_PATTERN } from "../../util/uuid.js";
import type { SkillsInlineKeyboardMarkup } from "../skills-keyboard.js";

/** The buttons of a skill draft's cards; each names the park its card was posted for. */
export type DraftCardAction = "approve" | "retry" | "abandon";

export interface DraftCardTap {
  draftId: string;
  parkSeq: number;
  action: DraftCardAction;
}

const LABELS: Readonly<Record<DraftCardAction, string>> = {
  approve: "✅ Approve",
  retry: "🔁 Retry",
  abandon: "🗑️ Abandon",
};

/** `actions` in one row, for the draft's park `parkSeq`. */
export function buildDraftCardKeyboard(
  { draftId, parkSeq }: Omit<DraftCardTap, "action">,
  actions: readonly DraftCardAction[],
): SkillsInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      actions.map((action) => ({
        text: LABELS[action],
        // Telegram caps it at 64 bytes: 6 + 36 + 1 + 7 + 1 leaves the park 13 digits.
        callback_data: `draft:${draftId}:${action}:${parkSeq}`,
      })),
    ],
  };
}

/** For grammY's `bot.callbackQuery(REGEX, ...)`; the groups are what {@link parseDraftCardTap} reads. */
export const DRAFT_CARD_CALLBACK_REGEX = new RegExp(
  `^draft:(${UUID_PATTERN}):(approve|retry|abandon):(\\d{1,9})$`,
);

/** Null on malformed input. */
export function parseDraftCardTap(data: string): DraftCardTap | null {
  const [, draftId, action, parkSeq] = DRAFT_CARD_CALLBACK_REGEX.exec(data) ?? [];
  if (draftId === undefined || parkSeq === undefined) return null;
  return match(action)
    .returnType<DraftCardTap | null>()
    .with("approve", "retry", "abandon", (known) => ({
      draftId,
      parkSeq: Number(parkSeq),
      action: known,
    }))
    .otherwise(() => null);
}
