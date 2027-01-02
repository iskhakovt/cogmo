/**
 * Which profile classes a profile may read memory of, and the Hindsight filter
 * that enforces it (design/memory.md → Memory Access Control via Tags). The
 * filter states what a reader may see: a fact whose only origin is missing,
 * unknown or of a deleted class matches nothing.
 */

import { match } from "ts-pattern";
import type { TagGroup } from "../memory/provider.js";
import { type MemoryOrigin, originTag, UNCLASSED_ORIGIN } from "./memory-tags.js";
import type { ProfileClass } from "./store/index.js";
import type { ProfileMemoryScope } from "./store/schema.js";

/** A class of the user's registry, as access decisions read it. */
export type ClassPolicy = Pick<ProfileClass, "name" | "restricted">;

/** The profile memory is read for. */
export interface MemoryReader {
  scope: ProfileMemoryScope | null;
  speakerClass: string | null;
}

/** A filter no row passes, whatever its tags, for a reader who may read nothing. */
const NOTHING: ReadonlyArray<TagGroup> = [
  { tags: [UNCLASSED_ORIGIN], match: "any_strict" },
  { not: { tags: [UNCLASSED_ORIGIN], match: "any" } },
];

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

/** The restricted classes a reader isn't cleared for. */
function deniedClasses(
  reader: MemoryReader,
  classes: ReadonlyArray<ClassPolicy>,
): ReadonlyArray<ClassPolicy> {
  const cleared = clearedClasses(reader, classes);
  return classes.filter((c) => c.restricted && !cleared.has(c.name));
}

/**
 * Whether a reader may be shown words of this origin outside memory: a
 * conversation it would take over, a scheduled task, a scheduled skill's
 * result, a coding task's failure, or a learned rule. Words of an unknown
 * origin, or of a class deleted since, may be any restricted class's.
 */
export function mayBeShown(
  reader: MemoryReader,
  origin: MemoryOrigin,
  classes: ReadonlyArray<ClassPolicy>,
): boolean {
  const denied = deniedClasses(reader, classes).map((c) => c.name);
  return match(origin)
    .with({ kind: "unclassed" }, () => true)
    .with({ kind: "class" }, ({ name }) =>
      classes.some((c) => c.name === name) ? !denied.includes(name) : denied.length === 0,
    )
    .with({ kind: "unknown" }, () => denied.length === 0)
    .exhaustive();
}

/**
 * The origin part of a reader's filter: a leaf for the origins it may read, and
 * one that hides a fact carrying an uncleared restricted class beside them. A
 * deleted class beside an origin it may read goes unseen, since the registry
 * no longer names it: writers give one origin, so only older facts carry two.
 */
export function originFilter(
  reader: MemoryReader,
  classes: ReadonlyArray<ClassPolicy>,
): TagGroup[] {
  const cleared = clearedClasses(reader, classes);
  const denied = deniedClasses(reader, classes);
  const namesClasses = (reader.scope?.profileClasses ?? []).length > 0;
  const admitted = namesClasses
    ? [...cleared].map(originTag)
    : [
        UNCLASSED_ORIGIN,
        ...classes.filter((c) => !denied.includes(c)).map((c) => originTag(c.name)),
      ];
  // Hindsight may read an empty tag list as no filter.
  if (admitted.length === 0) return [...NOTHING];
  return [
    { tags: admitted, match: "any_strict" },
    ...(denied.length > 0
      ? [{ not: { tags: denied.map((c) => originTag(c.name)), match: "any" as const } }]
      : []),
  ];
}
