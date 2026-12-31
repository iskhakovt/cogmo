/**
 * The labels every fact is retained with, and how Hindsight scopes the
 * observations it builds from it (design/memory.md → Memory Access Control via
 * Tags). The Observer's turns and the drain both build their items here, so a
 * fact carries exactly one origin tag and its observations carry all its tags.
 */

import type { RetainBatchItem } from "../memory/provider.js";
import type { ClassifiedMemory } from "./evolution/memory-extraction-schema.js";

/**
 * The origin of a fact a profile without a class wrote. Outside the
 * `profile_class:` prefix, so no class name equals it.
 */
export const UNCLASSED_ORIGIN = "origin:unclassed";

/** The tag naming who a fact comes from: a profile class, or null for a profile without one. */
export function originTag(profileClass: string | null): string {
  return profileClass === null ? UNCLASSED_ORIGIN : `profile_class:${profileClass}`;
}

/**
 * A fact's tags and observation scope. `combined` builds an observation only
 * from facts with the same whole tag set and gives it that set, so a filter
 * that hides a fact hides every observation built from it.
 */
export function memoryLabels(
  labels: Pick<ClassifiedMemory, "network" | "compartment" | "trust">,
  profileClass: string | null,
): Required<Pick<RetainBatchItem, "tags" | "observationScopes">> {
  return {
    tags: [
      `network:${labels.network}`,
      `compartment:${labels.compartment}`,
      `trust:${labels.trust}`,
      originTag(profileClass),
    ],
    observationScopes: "combined",
  };
}
