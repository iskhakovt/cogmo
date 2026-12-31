/**
 * An audit's documents sorted for the owner: what is wrong with a document's
 * origin, and which documents one decision can cover. Nothing here says what an
 * origin should be. That is the owner's to decide (`decisions.ts`).
 */

import { createHash } from "node:crypto";
import * as R from "remeda";
import type { BankFact } from "../../memory/memory-bank.js";
import type { Inventory } from "./inventory.js";
import { liveOrigins, originsOf } from "./origins.js";

/**
 * - `no_origin`: nothing says who the facts come from.
 * - `unknown_class`: an origin names a class that doesn't exist.
 * - `several_origins`: a document or a fact names more than one.
 * - `facts_differ`: a fact names another origin than its document.
 */
export type OriginProblem = "no_origin" | "unknown_class" | "several_origins" | "facts_differ";

export interface ReviewedDocument {
  id: string;
  facts: ReadonlyArray<BankFact>;
  /** The origins the document or a fact of it names. */
  origins: ReadonlyArray<string>;
  /** Null for a document with one live origin that its facts share. */
  problem: OriginProblem | null;
  source: string;
  speakers: ReadonlyArray<string>;
  createdAt: string | null;
  /** Written before the oldest class that still exists. A hint: a deleted class may be older. */
  beforeClasses: boolean;
}

export interface ReviewGroup {
  id: string;
  problem: OriginProblem | null;
  source: string;
  origins: ReadonlyArray<string>;
  speakers: ReadonlyArray<string>;
  beforeClasses: boolean;
  documents: ReadonlyArray<ReviewedDocument>;
}

export function reviewDocuments(
  inventory: Pick<Inventory, "documents" | "facts" | "classes" | "speakers">,
): ReadonlyArray<ReviewedDocument> {
  const live = liveOrigins(inventory.classes);
  const facts = R.groupBy(inventory.facts, (f) => f.documentId ?? undefined);
  const oldest = R.firstBy(inventory.classes, (c) => Date.parse(c.createdAt));
  return inventory.documents.map((d) => {
    const own = facts[d.id] ?? [];
    const named = [originsOf(d.tags), ...own.map((f) => originsOf(f.tags))];
    const origins = R.unique(named.flat()).sort();
    return {
      id: d.id,
      facts: own,
      origins,
      problem: problemOf(named, origins, live),
      source: R.unique(own.map((f) => f.source ?? "unknown"))
        .sort()
        .join("+"),
      speakers: [...(inventory.speakers[d.id] ?? [])].sort(),
      createdAt: d.createdAt,
      beforeClasses:
        oldest === undefined ||
        (d.createdAt !== null && Date.parse(d.createdAt) < Date.parse(oldest.createdAt)),
    };
  });
}

function problemOf(
  named: ReadonlyArray<ReadonlyArray<string>>,
  origins: ReadonlyArray<string>,
  live: ReadonlySet<string>,
): OriginProblem | null {
  if (origins.length === 0) return "no_origin";
  if (origins.some((o) => !live.has(o))) return "unknown_class";
  if (named.some((n) => n.length > 1)) return "several_origins";
  return named.every((n) => n.length === 1 && n[0] === origins[0]) ? null : "facts_differ";
}

/** Documents alike in everything the audit knows of them, largest group first within a problem. */
export function groupDocuments(
  documents: ReadonlyArray<ReviewedDocument>,
): ReadonlyArray<ReviewGroup> {
  return R.pipe(
    documents,
    R.groupBy(groupId),
    R.entries(),
    R.map(
      ([id, [first, ...rest]]): ReviewGroup => ({
        id,
        problem: first.problem,
        source: first.source,
        origins: first.origins,
        speakers: first.speakers,
        beforeClasses: first.beforeClasses,
        documents: [first, ...rest],
      }),
    ),
    R.sortBy(
      [(g) => g.problem === null, "asc"],
      [(g) => g.problem ?? "", "asc"],
      [(g) => g.documents.length, "desc"],
      [(g) => g.id, "asc"],
    ),
  );
}

/** The same documents group under the same id in a later audit. */
function groupId(d: ReviewedDocument): string {
  const alike = [d.problem, d.source, d.origins, d.speakers, d.beforeClasses];
  return createHash("sha256").update(JSON.stringify(alike)).digest("hex").slice(0, 8);
}
