import { match } from "ts-pattern";
import type { QuestionAnswerers, QuestionOutcome } from "../../agent/question.js";
import { type AbandonDraftDeps, type AbandonDraftError, abandonDraft } from "./abandon-draft.js";
import { approveDraftSpec } from "./approve-draft-spec.js";
import { describeDraftRefusal } from "./describe-status.js";
import { parseDraftCardTap } from "./draft-keyboard.js";
import { retryDraft } from "./retry-draft.js";
import type { DraftTapError } from "./tap-draft.js";

/** What a draft's owner decides on its cards: Approve, Retry or Abandon. */
export function draftQuestion(deps: AbandonDraftDeps): QuestionAnswerers {
  return new Map([["draft", (code, userId) => answerDraft(deps, code, userId)]]);
}

async function answerDraft(
  deps: AbandonDraftDeps,
  code: string,
  userId: string,
): Promise<QuestionOutcome | null> {
  const card = parseDraftCardTap(code);
  if (card === null) return null;
  const { draftId, parkSeq } = card;
  const tap = { draftId, parkSeq, userId };
  return match(card.action)
    .with("approve", async () =>
      (await approveDraftSpec(deps, tap)).match(
        ({ skillName }) =>
          replacedBy(
            `✍️ Skill ${skillName} is being written. The next message comes when it is ready or stuck; /skills shows where it is.`,
            "Approved",
          ),
        refused,
      ),
    )
    .with("retry", async () =>
      (await retryDraft(deps, tap)).match(
        ({ skillName }) =>
          replacedBy(
            `🔁 Skill ${skillName}: trying again. /skills shows where it is.`,
            "Trying again",
          ),
        refused,
      ),
    )
    .with("abandon", async () =>
      (await abandonDraft(deps, { draftId, userId, by: { kind: "card", parkSeq } })).match(
        ({ skillName }) => replacedBy(`🗑️ Draft of ${skillName} abandoned.`, "Abandoned"),
        refused,
      ),
    )
    .exhaustive();
}

/** Someone else's tap leaves the card to its owner; any other refusal ends it. */
function refused(error: DraftTapError | AbandonDraftError): QuestionOutcome {
  return match(error)
    .returnType<QuestionOutcome>()
    .with({ kind: "not_owner" }, () => ({
      toast: "Access denied — only whoever asked for this skill can decide on it.",
      question: { kind: "keep" },
    }))
    .with({ kind: "no_retry" }, () => replacedBy("Trying again can't help this draft. Abandon it."))
    .with({ kind: "not_found" }, { kind: "stale" }, { kind: "awaiting_approval" }, (gone) =>
      replacedBy(describeDraftRefusal(gone)),
    )
    .exhaustive();
}

/** The card becomes `text`, and its buttons go. */
function replacedBy(text: string, toast?: string): QuestionOutcome {
  return { toast: toast ?? text, question: { kind: "replace", text } };
}
