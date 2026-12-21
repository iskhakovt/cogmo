/**
 * A turn's view as compaction left it, recorded so the rows reproduce it
 * (design/turn-workflow.md → `turn_inputs`): `prepareTurn` records the
 * rewrite, and every rebuild of the view applies it to the rows under the
 * pins.
 */

import type { Message } from "../../llm/types.js";
import { type CompactionRewrite, formatSummaryMessage, truncationMarker } from "../context.js";
import type { ViewRewrite } from "../store/schema.js";

/**
 * The rewrite a turn records: none when compaction left the view unchanged,
 * or when the view leads with the summary the turn stored and the stored row
 * holds the same text, so the rows under its cutoff render the view. Else the
 * summary the view leads with, if any, and the id of the first row it keeps.
 *
 * `messageIds` is positionally aligned with the messages compaction was given.
 */
export function viewRewriteOf(args: {
  rewrite: CompactionRewrite | null;
  messageIds: ReadonlyArray<string | null>;
  /** The text of the summary through the turn's stored cutoff; null when it stored none. */
  storedSummary: string | null;
}): ViewRewrite | null {
  const { rewrite } = args;
  if (rewrite === null) return null;
  if (rewrite.summary !== null && rewrite.summary === args.storedSummary) return null;
  const keptFromMessageId = args.messageIds[rewrite.keptFrom];
  // Only a loaded summary has no id, and it is the first message, which a
  // rewrite never keeps verbatim: a summary replaces it, a cut drops it.
  if (keptFromMessageId === null || keptFromMessageId === undefined) {
    throw new Error(`compaction kept position ${rewrite.keptFrom}, which no row backs`);
  }
  return { summary: rewrite.summary, keptFromMessageId };
}

/**
 * The view `rewrite` describes over `messages`, the rows under the pins as
 * they render, positionally aligned with `messageIds`: unchanged without a
 * rewrite; else the rows from `keptFromMessageId` on, led by the summary, or
 * without one by the truncation marker when the first row kept is not a user
 * row, as truncation leads a cut.
 */
export function applyViewRewrite(
  messages: ReadonlyArray<Message>,
  messageIds: ReadonlyArray<string | null>,
  rewrite: ViewRewrite | null,
): Message[] {
  if (rewrite === null) return [...messages];
  const from = messageIds.indexOf(rewrite.keptFromMessageId);
  if (from === -1) {
    throw new Error(`the pinned rows hold no row ${rewrite.keptFromMessageId}`);
  }
  const kept = messages.slice(from);
  if (rewrite.summary !== null) return [formatSummaryMessage(rewrite.summary), ...kept];
  return kept[0]?.role === "user" ? kept : [truncationMarker(), ...kept];
}
