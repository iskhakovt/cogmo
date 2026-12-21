import type { Message } from "../../llm/types.js";
import { type RequestHead, TranscriptHasher } from "../transcript-head.js";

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
