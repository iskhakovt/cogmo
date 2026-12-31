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

const CLASS_PREFIX = "profile_class:";

/** The tag naming who a fact comes from: a profile class, or null for a profile without one. */
export function originTag(profileClass: string | null): string {
  return profileClass === null ? UNCLASSED_ORIGIN : `${CLASS_PREFIX}${profileClass}`;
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

/** An origin as a row records it: its tag, or null for an unknown one. */
export function recordedOrigin(origin: MemoryOrigin): string | null {
  return originTags(origin)[0] ?? null;
}

/** The origin a row recorded; null, as on a row older than the record, is unknown. */
export function originFrom(recorded: string | null): MemoryOrigin {
  if (recorded === null) return { kind: "unknown" };
  if (recorded === UNCLASSED_ORIGIN) return { kind: "unclassed" };
  if (!recorded.startsWith(CLASS_PREFIX)) throw new Error("a recorded origin that names none");
  return { kind: "class", name: recorded.slice(CLASS_PREFIX.length) };
}

/** The one origin all of these are, or unknown where they differ or there is none. */
export function commonOrigin(origins: ReadonlyArray<MemoryOrigin>): MemoryOrigin {
  const [first, ...others] = R.uniqueWith(origins, R.isDeepEqual);
  return first === undefined || others.length > 0 ? { kind: "unknown" } : first;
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
