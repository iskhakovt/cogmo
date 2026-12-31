/** The owner's word on where a document's facts come from. */

import { z } from "zod";
import { originTag, UNCLASSED_ORIGIN } from "../memory-tags.js";

export const DecisionSchema = z.object({
  decidedAt: z.iso.datetime(),
  /** Null withholds: the facts keep no origin, and no reader is cleared for them. */
  origin: z.string().nullable(),
  /** Each document with a digest of what the owner could review of it. */
  documents: z.array(z.object({ id: z.string(), digest: z.string() })).readonly(),
});
export type Decision = z.infer<typeof DecisionSchema>;

/** A document as a decision knows it: `digest` covers its text and its facts' (`review.ts`). */
export interface Decidable {
  id: string;
  digest: string;
}

export function decide(
  documents: ReadonlyArray<Decidable>,
  origin: string | null,
  now: Date,
): Decision {
  return {
    decidedAt: now.toISOString(),
    origin,
    documents: documents.map(({ id, digest }) => ({ id, digest })),
  };
}

export type DocumentDecision =
  | { kind: "none" }
  /** The last decision was made on other content under the document's id. */
  | { kind: "outdated" }
  | { kind: "withheld" }
  | { kind: "origin"; origin: string };

/** What was last decided on a document, if it still is what was decided on. */
export function decisionOn(
  document: Decidable,
  decisions: ReadonlyArray<Decision>,
): DocumentDecision {
  const last = decisions.findLast((d) => d.documents.some((x) => x.id === document.id));
  if (last === undefined) return { kind: "none" };
  if (!last.documents.some((x) => x.id === document.id && x.digest === document.digest)) {
    return { kind: "outdated" };
  }
  return last.origin === null ? { kind: "withheld" } : { kind: "origin", origin: last.origin };
}

/** What `--origin` may say: `unclassed`, `class:<name>` or `withhold`. */
export function parseOrigin(value: string): { origin: string | null } | null {
  if (value === "unclassed") return { origin: UNCLASSED_ORIGIN };
  if (value === "withhold") return { origin: null };
  const name = value.match(/^class:(.+)$/)?.[1];
  return name === undefined ? null : { origin: originTag(name) };
}
