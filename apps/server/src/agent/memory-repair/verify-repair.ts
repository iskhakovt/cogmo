/** Whether a settled bank is what its audit and the owner's decisions make it. */

import * as R from "remeda";
import type { BankContents, BankObservation } from "../../memory/memory-bank.js";
import type { Inventory } from "./inventory.js";
import { originsOf, sameTags } from "./origins.js";
import { changedSince } from "./plan-repair.js";

export type RepairIssue =
  /** A document or fact came, went or changed beside its origin. */
  | { kind: "changed"; id: string }
  /** A document's origin isn't its target, or its observations aren't `combined`. */
  | { kind: "document_labels"; id: string }
  | { kind: "fact_origin"; id: string }
  | { kind: "not_consolidated"; id: string }
  /** An observation names no source, or one the bank doesn't hold. */
  | { kind: "observation_sources"; id: string }
  /** An observation's tags aren't those of every fact it was built from. */
  | { kind: "observation_tags"; id: string };

export function verifyRepair(
  audited: Inventory,
  current: BankContents,
  targets: ReadonlyMap<string, string | null>,
): ReadonlyArray<RepairIssue> {
  const wanted = (documentId: string | null): ReadonlyArray<string> => {
    const target = documentId === null ? undefined : targets.get(documentId);
    return target == null ? [] : [target];
  };
  return [
    ...changedSince(audited, current).map((id) => ({ kind: "changed" as const, id })),
    ...current.documents
      .filter(
        (d) => d.observationScopes !== "combined" || !sameTags(originsOf(d.tags), wanted(d.id)),
      )
      .map(({ id }) => ({ kind: "document_labels" as const, id })),
    ...current.facts
      .filter((f) => !sameTags(originsOf(f.tags), wanted(f.documentId)))
      .map(({ id }) => ({ kind: "fact_origin" as const, id })),
    ...current.facts
      .filter((f) => f.consolidation !== "done")
      .map(({ id }) => ({ kind: "not_consolidated" as const, id })),
    ...staleObservations(current),
  ];
}

type ObservationIssue = Extract<RepairIssue, { kind: `observation_${string}` }>;

/** The observations that don't carry exactly the tags of every fact they came from. */
export function staleObservations(
  bank: Pick<BankContents, "facts" | "observations">,
): ReadonlyArray<ObservationIssue> {
  const facts = new Map(bank.facts.map((f) => [f.id, f]));
  return bank.observations.flatMap((o): ObservationIssue[] => {
    const sources = o.sourceIds.map((id) => facts.get(id));
    if (sources.length === 0 || sources.includes(undefined)) {
      return [{ kind: "observation_sources", id: o.id }];
    }
    return sources.every((s) => s !== undefined && sameTags(s.tags, o.tags))
      ? []
      : [{ kind: "observation_tags", id: o.id }];
  });
}

/**
 * The facts to clear so that every stale observation is deleted: one the bank
 * holds for each. An observation none of whose sources exist has none.
 */
export function factsToClear(
  bank: Pick<BankContents, "facts" | "observations">,
): ReadonlyArray<string> {
  const held = new Set(bank.facts.map((f) => f.id));
  const stale = new Set(staleObservations(bank).map((o) => o.id));
  return R.pipe(
    bank.observations.filter((o) => stale.has(o.id)),
    R.map((o: BankObservation) => o.sourceIds.find((id) => held.has(id))),
    R.filter(R.isNonNullish),
    R.unique(),
  );
}
