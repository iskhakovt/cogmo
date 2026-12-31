/**
 * Which profile classes a profile may read memory of, and the Hindsight filter
 * that enforces it (design/memory.md → Memory Access Control via Tags). The
 * filter states what a reader may see: a fact whose origin tag is missing,
 * unknown or of a deleted class matches nothing.
 */

import type { TagGroup } from "../memory/provider.js";
import { originTag, UNCLASSED_ORIGIN } from "./memory-tags.js";
import type { ProfileClass } from "./store/index.js";
import type { ProfileMemoryScope } from "./store/schema.js";

/** A class of the user's registry, as access decisions read it. */
export type ClassPolicy = Pick<ProfileClass, "name" | "restricted">;

/** The profile memory is read for. */
export interface MemoryReader {
  scope: ProfileMemoryScope | null;
  speakerClass: string | null;
}

/** Tags no stored fact carries, for a reader who may read nothing. */
const NO_ORIGIN = "origin:none";

/**
 * The live classes a reader speaks as or is granted by its scope. A name the
 * registry doesn't hold grants nothing, so a grant can't outlive its class.
 */
function clearedClasses(
  reader: MemoryReader,
  classes: ReadonlyArray<ClassPolicy>,
): ReadonlySet<string> {
  const claimed = [...(reader.scope?.profileClasses ?? []), reader.speakerClass];
  return new Set(classes.map((c) => c.name).filter((name) => claimed.includes(name)));
}

/**
 * The origin part of a reader's filter. The first leaf admits the origins the
 * reader may read: those its scope names and its own class, or, when the scope
 * names none, facts without a class and every class that is open or cleared.
 * The second hides a fact that also carries a restricted class the reader isn't
 * cleared for.
 */
export function originFilter(
  reader: MemoryReader,
  classes: ReadonlyArray<ClassPolicy>,
): TagGroup[] {
  const cleared = clearedClasses(reader, classes);
  const denied = classes.filter((c) => c.restricted && !cleared.has(c.name));
  const namesClasses = (reader.scope?.profileClasses ?? []).length > 0;
  const admitted = namesClasses
    ? [...cleared].map(originTag)
    : [
        UNCLASSED_ORIGIN,
        ...classes.filter((c) => !denied.includes(c)).map((c) => originTag(c.name)),
      ];
  return [
    // Hindsight may read an empty tag list as no filter.
    { tags: admitted.length > 0 ? admitted : [NO_ORIGIN], match: "any_strict" },
    ...(denied.length > 0
      ? [{ not: { tags: denied.map((c) => originTag(c.name)), match: "any" as const } }]
      : []),
  ];
}
