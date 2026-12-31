/** What a repair has to change, or why it may not start. */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { BankContents, BankFact } from "../../memory/memory-bank.js";
import { originTag } from "../memory-tags.js";
import { type Decision, type DocumentDecision, decisionOn } from "./decisions.js";
import type { Inventory } from "./inventory.js";
import { isOrigin, liveOrigins, originsOf, sameTags, withOrigin } from "./origins.js";
import { type ReviewedDocument, reviewDocuments } from "./review.js";

export type PlanError =
  /** The bank isn't the audited one: these documents or facts came, went or changed. */
  | { kind: "changed_since_audit"; ids: ReadonlyArray<string> }
  | { kind: "undecided"; documentIds: ReadonlyArray<string> }
  | { kind: "decided_on_unknown_class"; documentIds: ReadonlyArray<string> }
  /** Labels are set by document, so these can't be corrected. */
  | { kind: "facts_without_document"; factIds: ReadonlyArray<string> };

export interface RepairPlan {
  /** Every document's one origin, null where it is withheld. */
  targets: ReadonlyMap<string, string | null>;
  /** The documents whose labels or scoping differ from their target. */
  relabel: ReadonlyArray<Relabel>;
}

/** The tag sets to give a document, one after the other. */
export interface Relabel {
  documentId: string;
  steps: ReadonlyArray<ReadonlyArray<string>>;
}

export interface RepairInput {
  audited: Inventory;
  current: BankContents;
  /** The classes that exist now. */
  classes: Inventory["classes"];
  decisions: ReadonlyArray<Decision>;
}

export function planRepair(input: RepairInput): Result<RepairPlan, PlanError> {
  const { audited, current, decisions } = input;
  const orphans = current.facts.filter((f) => f.documentId === null).map((f) => f.id);
  if (orphans.length > 0) return err({ kind: "facts_without_document", factIds: orphans });
  const documents = reviewDocuments({ ...current, classes: input.classes, speakers: {} });
  const decided = documents.map((document) => {
    const decision = decisionOn(document, decisions);
    return { document, target: targetOf(document, decision), isDecided: decision.kind !== "none" };
  });
  const changed = [
    ...changedSince(audited, current),
    ...movedOrigins(
      audited,
      current,
      decided.filter((d) => !d.isDecided).map((d) => d.document.id),
    ),
  ];
  if (changed.length > 0) return err({ kind: "changed_since_audit", ids: R.unique(changed) });
  const undecided = decided.filter((d) => d.target === undefined).map((d) => d.document.id);
  if (undecided.length > 0) return err({ kind: "undecided", documentIds: undecided });
  const live = liveOrigins(input.classes);
  const dead = decided
    .filter(({ target }) => typeof target === "string" && !live.has(target))
    .map((d) => d.document.id);
  if (dead.length > 0) return err({ kind: "decided_on_unknown_class", documentIds: dead });

  const targets = new Map(decided.map(({ document, target }) => [document.id, target ?? null]));
  const facts = R.groupBy(current.facts, (f) => f.documentId ?? undefined);
  const restricted = input.classes.filter((c) => c.restricted).map((c) => originTag(c.name));
  const relabel = current.documents
    .map(({ id, tags, observationScopes }): Relabel => {
      const steps = relabelSteps(tags, facts[id] ?? [], targets.get(id) ?? null, restricted);
      const rescope = steps.length === 0 && observationScopes !== "combined";
      return { documentId: id, steps: rescope ? [tags] : steps };
    })
    .filter((r) => r.steps.length > 0);
  return ok({ targets, relabel });
}

/** The origin a document is to have: as decided, or the one it has where nothing is wrong. */
function targetOf(
  document: ReviewedDocument,
  decision: DocumentDecision,
): string | null | undefined {
  return match(decision)
    .with({ kind: "origin" }, ({ origin }) => origin)
    .with({ kind: "withheld" }, () => null)
    .with({ kind: "none" }, () => (document.problem === null ? document.origins[0] : undefined))
    .exhaustive();
}

/**
 * Hindsight changes a fact's tags by what its document's tags lost and gained.
 * Where a fact's origins aren't its document's, the document first takes all of
 * them, so that dropping them reaches every fact, and then drops the target too
 * if it had it, so that every fact gains it.
 *
 * With its facts' origins the document takes every restricted class. So no step
 * shows a reader a fact that neither the facts as they were nor the target does,
 * and a run that dies between two leaves none open.
 */
function relabelSteps(
  tags: ReadonlyArray<string>,
  facts: ReadonlyArray<BankFact>,
  target: string | null,
  restricted: ReadonlyArray<string>,
): ReadonlyArray<ReadonlyArray<string>> {
  const final = withOrigin(tags, target);
  const own = originsOf(tags);
  if (facts.every((f) => sameTags(originsOf(f.tags), own))) {
    return sameTags(final, tags) ? [] : [final];
  }
  const labels = withOrigin(tags, null);
  const all = R.unique([...own, ...facts.flatMap((f) => originsOf(f.tags)), ...restricted]);
  const hadTarget = target !== null && own.includes(target);
  return [[...labels, ...all], ...(hadTarget ? [labels] : []), final];
}

/**
 * The documents and facts that came, went or changed since the audit, in
 * anything a repair leaves alone: ids, text, dates and the tags beside the origin.
 */
export function changedSince(
  audited: Pick<BankContents, "documents" | "facts">,
  current: Pick<BankContents, "documents" | "facts">,
): ReadonlyArray<string> {
  const labels = (tags: ReadonlyArray<string>) => tags.filter((t) => !isOrigin(t)).sort();
  return [
    ...differing(audited.documents, current.documents, (d) => [labels(d.tags), d.createdAt]),
    ...differing(audited.facts, current.facts, (f) => [
      f.documentId,
      f.kind,
      f.text,
      labels(f.tags),
      f.mentionedAt,
      f.occurredStart,
      f.occurredEnd,
    ]),
  ];
}

/** Which of `documentIds` have other origins than audited, on themselves or a fact. */
function movedOrigins(
  audited: Pick<BankContents, "documents" | "facts">,
  current: Pick<BankContents, "documents" | "facts">,
  documentIds: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const kept = new Set(documentIds);
  const only = (bank: Pick<BankContents, "documents" | "facts">) => ({
    documents: bank.documents.filter((d) => kept.has(d.id)),
    facts: bank.facts.filter((f) => f.documentId !== null && kept.has(f.documentId)),
  });
  const [before, after] = [only(audited), only(current)];
  return [
    ...differing(before.documents, after.documents, (d) => originsOf(d.tags)),
    ...differing(before.facts, after.facts, (f) => originsOf(f.tags)),
  ];
}

function differing<T extends { id: string }>(
  before: ReadonlyArray<T>,
  after: ReadonlyArray<T>,
  content: (row: T) => unknown,
): ReadonlyArray<string> {
  const digest = (rows: ReadonlyArray<T>) =>
    new Map(rows.map((r) => [r.id, JSON.stringify(content(r))]));
  const [old, now] = [digest(before), digest(after)];
  return R.unique([...old.keys(), ...now.keys()]).filter((id) => old.get(id) !== now.get(id));
}
