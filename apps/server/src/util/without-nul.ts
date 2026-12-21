import * as R from "remeda";

const NUL = "\u0000";
const REPLACEMENT = "\uFFFD";

/**
 * `value` with every NUL in its strings replaced by U+FFFD, at every depth of
 * its arrays and plain objects, keys included. Postgres text and `jsonb`
 * hold no NUL, so a value from outside (a model's response, a tool's output)
 * passes through here once, where it enters, and everything after reads the
 * same value. A value with no NUL is returned as it is, the same reference;
 * a replacement copies only the containers on its path. Other objects (class
 * instances) are left alone.
 */
export function withoutNul<T>(value: T): T {
  // The walk maps each string to a string and each container to one of the
  // same shape, which TypeScript can't carry through `unknown`.
  return strip(value) as T;
}

function stripText(text: string): string {
  return text.includes(NUL) ? text.replaceAll(NUL, REPLACEMENT) : text;
}

function strip(value: unknown): unknown {
  if (typeof value === "string") return stripText(value);
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    const stripped = items.map(strip);
    return stripped.every((item, i) => item === items[i]) ? value : stripped;
  }
  if (R.isPlainObject(value)) {
    const entries = Object.entries(value);
    const stripped = entries.map(([key, member]) => [stripText(key), strip(member)] as const);
    const unchanged = stripped.every(
      ([key, member], i) => key === entries[i]?.[0] && member === entries[i]?.[1],
    );
    return unchanged ? value : Object.fromEntries(stripped);
  }
  return value;
}
