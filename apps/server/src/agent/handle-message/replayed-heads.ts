import type { Message } from "../../llm/types.js";
import { type RequestHead, type SentRequest, TranscriptHasher } from "../transcript-head.js";

/**
 * The in-turn head check over rows (design/prompt-caching.md → Head check):
 * the first stored iteration whose request head the rebuilt transcript no
 * longer has, or null when every one holds. `messages` is the rebuilt view
 * with the messages the loop appended over the stored iterations; each
 * iteration's request is a prefix of it, since no sent message changes.
 * `heads` are the stored iterations' heads, in iteration order from 1.
 */
export function firstDivergingIteration(
  base: string,
  messages: ReadonlyArray<Message>,
  heads: ReadonlyArray<RequestHead>,
): number | null {
  const hasher = new TranscriptHasher();
  let chain: RequestHead = { length: 0, digest: base };
  for (const [index, stored] of heads.entries()) {
    if (stored.length < chain.length || stored.length > messages.length) return index + 1;
    chain = hasher.extend(chain, messages.slice(0, stored.length), chain.length);
    if (chain.digest !== stored.digest) return index + 1;
  }
  return null;
}

/**
 * The in-turn head check over the requests a turn sent, one per iteration
 * from 1: the first iteration whose request is not the one before it extended
 * by the messages the loop appended between them, or null when each is.
 * `appended` is every message the loop appended after the view, which the
 * first request ends on.
 *
 * Reads no view, so it holds where the view's bytes are not rendered, and
 * every attempt over the same rows finds the same iteration. A view that
 * changes after the last request is the across-turn check's. A request
 * without a digest gets no comparison.
 */
export function firstDivergingRequest(
  sent: ReadonlyArray<SentRequest>,
  appended: ReadonlyArray<Message>,
): number | null {
  const viewLength = sent[0]?.length ?? 0;
  const hasher = new TranscriptHasher();
  const index = sent.findIndex((request, i) => {
    const previous = sent[i - 1];
    if (previous === undefined || previous.digest === null || request.digest === null) return false;
    const extended = hasher.extend(
      { length: previous.length, digest: previous.digest },
      appended.slice(0, request.length - viewLength),
      previous.length - viewLength,
    );
    return extended.length !== request.length || extended.digest !== request.digest;
  });
  return index === -1 ? null : index + 1;
}
