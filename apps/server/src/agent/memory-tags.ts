/**
 * The labels every fact is retained with (design/memory.md → Memory Access
 * Control via Tags). Both memory writers, the Observer's turns and the drain,
 * take them from here.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import type { RetainBatchItem } from "../memory/provider.js";
import type { ClassifiedMemory } from "./evolution/memory-extraction-schema.js";
import type { Profile } from "./store/index.js";

/**
 * The origin of a fact a profile without a class wrote. Outside the
 * `profile_class:` prefix, so no class name equals it.
 */
export const UNCLASSED_ORIGIN = "origin:unclassed";

/**
 * On a document while a repair takes its origins apart (`relabelSteps`). No
 * reader is cleared for a fact that carries it, whatever origins it has beside it.
 */
export const UNDER_REPAIR = "origin:under-repair";

/** The tag naming who a fact comes from: a profile class, or null for a profile without one. */
export function originTag(profileClass: string | null): string {
  return profileClass === null ? UNCLASSED_ORIGIN : `profile_class:${profileClass}`;
}

/**
 * Who a fact comes from. `unknown` where nothing recorded says: it is never
 * taken for `unclassed`, which every profile without a list of classes reads.
 */
export type MemoryOrigin =
  { kind: "class"; name: string } | { kind: "unclassed" } | { kind: "unknown" };

/** The origin of what a profile of this class, or of none, says or stages. */
export function originOf(profileClass: string | null): MemoryOrigin {
  return profileClass === null ? { kind: "unclassed" } : { kind: "class", name: profileClass };
}

/**
 * The origin of what a profile says to `userId`. Another user's profile has
 * classes of another registry, which say nothing about this user's bank.
 */
export function speakerOrigin(
  profile: Pick<Profile, "userId" | "profileClass"> | undefined,
  userId: string,
): MemoryOrigin {
  if (profile === undefined) return { kind: "unknown" };
  if (profile.userId !== null && profile.userId !== userId) return { kind: "unknown" };
  return originOf(profile.profileClass);
}

/** Whether two origins are known and the same. */
export function isSameOrigin(a: MemoryOrigin, b: MemoryOrigin): boolean {
  return a.kind !== "unknown" && R.isDeepEqual(a, b);
}

/**
 * A fact's tags and observation scope. A fact of unknown origin gets no origin
 * tag, so no reader is cleared for it. `combined` builds an observation only
 * from facts with the same whole tag set and gives it that set, so a filter
 * that hides a fact hides every observation built from it.
 */
export function memoryLabels(
  labels: Pick<ClassifiedMemory, "network" | "compartment" | "trust">,
  origin: MemoryOrigin,
): Required<Pick<RetainBatchItem, "tags" | "observationScopes">> {
  return {
    tags: [
      `network:${labels.network}`,
      `compartment:${labels.compartment}`,
      `trust:${labels.trust}`,
      ...originTags(origin),
    ],
    observationScopes: "combined",
  };
}

function originTags(origin: MemoryOrigin): string[] {
  return match(origin)
    .with({ kind: "class" }, ({ name }) => [originTag(name)])
    .with({ kind: "unclassed" }, () => [UNCLASSED_ORIGIN])
    .with({ kind: "unknown" }, () => [])
    .exhaustive();
}
