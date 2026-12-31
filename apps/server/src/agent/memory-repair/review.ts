/**
 * An audit's documents sorted for the owner: what is wrong with a document's
 * origin, and which documents one decision can cover. Nothing here says what an
 * origin should be. That is the owner's to decide (`decisions.ts`).
 */

import { createHash } from "node:crypto";
import * as R from "remeda";
import type { BankDocument, BankFact } from "../../memory/memory-bank.js";
import { type Decision, decisionOn } from "./decisions.js";
import type { Inventory } from "./inventory.js";
import { liveOrigins, originsOf } from "./origins.js";

/**
 * - `no_origin`: nothing says who the facts come from.
 * - `unknown_class`: an origin names a class that doesn't exist.
 * - `several_origins`: a document or a fact names more than one.
 * - `facts_differ`: a fact names another origin than its document.
 * - `changed_since_decision`: something else was written under the id of a
 *   document already decided on. Its origin may be the decided one, which the
 *   repair gave it, so it says nothing of the new content.
 */
export type OriginProblem =
  "no_origin" | "unknown_class" | "several_origins" | "facts_differ" | "changed_since_decision";

export interface ReviewedDocument {
  id: string;
  facts: ReadonlyArray<BankFact>;
  contentHash: string | null;
  digest: string;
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
  decisions: ReadonlyArray<Decision>,
): ReadonlyArray<ReviewedDocument> {
  const live = liveOrigins(inventory.classes);
  const facts = R.groupBy(inventory.facts, (f) => f.documentId ?? undefined);
  const oldest = R.firstBy(inventory.classes, (c) => Date.parse(c.createdAt));
  return inventory.documents.map((d) => {
    const own = facts[d.id] ?? [];
    const named = [originsOf(d.tags), ...own.map((f) => originsOf(f.tags))];
    const origins = R.unique(named.flat()).sort();
    const digest = contentDigest(d, own);
    const outdated = decisionOn({ id: d.id, digest }, decisions).kind === "outdated";
    return {
      id: d.id,
      facts: own,
      contentHash: d.contentHash,
      digest,
      origins,
      problem: outdated ? "changed_since_decision" : problemOf(named, origins, live),
      source: R.unique(own.map(({ metadata }) => String(metadata.source ?? "unknown")))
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

/** All a reader could be told of a fact. Its tags are what a repair corrects, so they stay out. */
export function factContent(f: BankFact): ReadonlyArray<string | null> {
  return [
    f.documentId,
    f.kind,
    f.text,
    f.context,
    JSON.stringify(f.metadata),
    JSON.stringify(f.entities),
    f.mentionedAt,
    f.occurredStart,
    f.occurredEnd,
  ];
}

function contentDigest(d: BankDocument, facts: ReadonlyArray<BankFact>): string {
  const rows = R.sortBy(facts, (f) => f.id).map((f) => [f.id, ...factContent(f)]);
  return sha256([d.contentHash, d.createdAt, rows]);
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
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
    R.groupBy((d) => JSON.stringify([d.problem, d.source, d.origins, d.speakers, d.beforeClasses])),
    R.entries(),
    R.map(
      ([alike, [first, ...rest]]): ReviewGroup => ({
        id: groupId(alike, [first, ...rest]),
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

/**
 * A group is its documents as they are: a later audit that finds another one
 * like them, or one changed, gives it another id. So a decision by id never
 * covers what a review of that id didn't show.
 */
function groupId(alike: string, documents: ReadonlyArray<ReviewedDocument>): string {
  const members = R.sortBy(documents, (d) => d.id).map((d) => [d.id, d.digest]);
  return sha256([alike, members]).slice(0, 8);
}
