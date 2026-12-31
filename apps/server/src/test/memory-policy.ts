/**
 * Who may read a fact, stated from the design's words
 * (design/memory.md → Memory Access Control via Tags) and never from the
 * filter, so a check that compares the two can fail.
 */

import type { ProfileMemoryScope } from "../agent/store/schema.js";

export interface PolicyClass {
  name: string;
  restricted: boolean;
}

export interface Reader {
  scope: ProfileMemoryScope | null;
  speakerClass: string | null;
}

export interface FactLabels {
  compartment: string;
  trust: string;
  /** The class of the profile whose turn the fact comes from; null for one without a class. */
  profileClass: string | null;
}

/** May `reader` read `fact`, and an observation built only from facts like it? */
export function mayRead(
  reader: Reader,
  fact: FactLabels,
  classes: ReadonlyArray<PolicyClass>,
): boolean {
  const { scope, speakerClass } = reader;
  const named = scope?.profileClasses ?? [];
  const own = fact.profileClass !== null && fact.profileClass === speakerClass;
  const granted = fact.profileClass !== null && named.includes(fact.profileClass);
  if (fact.profileClass !== null && !own && !granted) {
    const cls = classes.find((c) => c.name === fact.profileClass);
    if (cls === undefined || cls.restricted) return false;
  }
  // A scope that names classes reads those and the reader's own.
  if (named.length > 0 && !own && !granted) return false;
  if (scope === null) return true;
  return scope.compartments.includes(fact.compartment) && scope.trust.includes(fact.trust);
}
