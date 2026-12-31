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
  /**
   * The classes of the profiles whose turns the fact comes from, null for a
   * profile without one. A writer gives a fact exactly one; none means its
   * origin is unknown. A deleted class beside a readable one hides the fact
   * here, though no filter can see it.
   */
  origins: ReadonlyArray<string | null>;
}

/** May `reader` read `fact`, and an observation built only from facts like it? */
export function mayRead(
  reader: Reader,
  fact: FactLabels,
  classes: ReadonlyArray<PolicyClass>,
): boolean {
  const { scope, speakerClass } = reader;
  const named = scope?.profileClasses ?? [];
  // A grant counts only while its class exists.
  const cleared = (origin: string | null) =>
    classes.some((c) => c.name === origin) &&
    origin !== null &&
    (origin === speakerClass || named.includes(origin));
  if (fact.origins.length === 0) return false;
  for (const origin of fact.origins) {
    if (origin === null || cleared(origin)) continue;
    const cls = classes.find((c) => c.name === origin);
    if (cls === undefined || cls.restricted) return false;
  }
  // A scope that names classes reads those and the reader's own.
  if (named.length > 0 && !fact.origins.some(cleared)) return false;
  if (scope === null) return true;
  return scope.compartments.includes(fact.compartment) && scope.trust.includes(fact.trust);
}
