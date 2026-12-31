import { originTag, UNCLASSED_ORIGIN, UNDER_REPAIR } from "../memory-tags.js";

const CLASS_PREFIX = originTag("");

/** Whether a tag says who a fact comes from, or that a repair is still settling it. */
export function isOrigin(tag: string): boolean {
  return tag === UNCLASSED_ORIGIN || tag === UNDER_REPAIR || tag.startsWith(CLASS_PREFIX);
}

/** The origins readers can be cleared for: unclassed, and the classes that exist. */
export function liveOrigins(classes: ReadonlyArray<{ name: string }>): ReadonlySet<string> {
  return new Set([UNCLASSED_ORIGIN, ...classes.map((c) => originTag(c.name))]);
}

export function originsOf(tags: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...new Set(tags.filter(isOrigin))].sort();
}

/** `tags` with `origin` for its origins; null leaves none, so no reader is cleared for it. */
export function withOrigin(tags: ReadonlyArray<string>, origin: string | null): string[] {
  return [...tags.filter((t) => !isOrigin(t)), ...(origin === null ? [] : [origin])];
}

export function sameTags(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((t) => right.has(t));
}
