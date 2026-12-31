/** The owner's word on where a document's facts come from. */

import { createHash } from "node:crypto";
import { z } from "zod";
import { originTag, UNCLASSED_ORIGIN } from "../memory-tags.js";
import type { ReviewedDocument } from "./review.js";

export const DecisionSchema = z.object({
  decidedAt: z.iso.datetime(),
  /** Null withholds: the facts keep no origin, and no reader is cleared for them. */
  origin: z.string().nullable(),
  documents: z.array(z.object({ id: z.string(), facts: z.string() })).readonly(),
});
export type Decision = z.infer<typeof DecisionSchema>;

/**
 * A document's facts as a decision saw them. A document retained again under
 * its id has new facts, which nobody has decided on.
 */
export function factsDigest(facts: ReadonlyArray<{ id: string }>): string {
  const ids = facts.map((f) => f.id).sort();
  return createHash("sha256").update(ids.join("\n")).digest("hex").slice(0, 16);
}

export function decide(
  documents: ReadonlyArray<ReviewedDocument>,
  origin: string | null,
  now: Date,
): Decision {
  return {
    decidedAt: now.toISOString(),
    origin,
    documents: documents.map((d) => ({ id: d.id, facts: factsDigest(d.facts) })),
  };
}

export type DocumentDecision =
  { kind: "none" } | { kind: "withheld" } | { kind: "origin"; origin: string };

/** What was last decided on a document as it is. */
export function decisionOn(
  document: Pick<ReviewedDocument, "id" | "facts">,
  decisions: ReadonlyArray<Decision>,
): DocumentDecision {
  const facts = factsDigest(document.facts);
  const last = decisions.findLast((d) =>
    d.documents.some((x) => x.id === document.id && x.facts === facts),
  );
  if (last === undefined) return { kind: "none" };
  return last.origin === null ? { kind: "withheld" } : { kind: "origin", origin: last.origin };
}

/** What `--origin` may say: `unclassed`, `class:<name>` or `withhold`. */
export function parseOrigin(value: string): { origin: string | null } | null {
  if (value === "unclassed") return { origin: UNCLASSED_ORIGIN };
  if (value === "withhold") return { origin: null };
  const name = value.match(/^class:(.+)$/)?.[1];
  return name === undefined ? null : { origin: originTag(name) };
}
