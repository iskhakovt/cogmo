import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";

const NUL = "\u0000";
const REPLACEMENT = "\uFFFD";

/** Whether `text` holds a NUL, which Postgres text and `jsonb` refuse. */
export function hasNul(text: string): boolean {
  return text.includes(NUL);
}

/** `text` with every NUL replaced by U+FFFD; `text` itself when it holds none. */
export function textWithoutNul(text: string): string {
  return hasNul(text) ? text.replaceAll(NUL, REPLACEMENT) : text;
}

type Container = unknown[] | Record<PropertyKey, unknown>;

function isContainer(value: unknown): value is Container {
  return Array.isArray(value) || R.isPlainObject(value);
}

/**
 * `value` with every NUL in its string values replaced by U+FFFD, at every
 * depth of its arrays and plain objects; `nul_in_key` when an object key
 * holds one, since a replaced key can collide with another. The replacement
 * is not one-to-one, so it is for values nothing is keyed on. A value with no
 * NUL is returned as it is, the same reference; one with a NUL is copied.
 * Other objects (class instances) are left alone. The walk is iterative, so
 * no depth of nesting throws.
 */
export function withoutNul<T>(value: T): Result<T, { kind: "nul_in_key" }> {
  if (typeof value === "string") {
    // A string maps to a string, which TypeScript can't carry through `T`.
    return ok(textWithoutNul(value) as T);
  }
  if (!isContainer(value)) return ok(value);

  // Pass 1: every container reachable from `value`, refusing a NUL key, and
  // whether any string value holds a NUL.
  const containers = new Set<Container>();
  const pending: Container[] = [value];
  let replaces = false;
  for (let source = pending.pop(); source !== undefined; source = pending.pop()) {
    if (containers.has(source)) continue;
    containers.add(source);
    for (const [key, member] of Object.entries(source)) {
      if (!Array.isArray(source) && hasNul(key)) return err({ kind: "nul_in_key" });
      if (typeof member === "string") replaces ||= hasNul(member);
      // One push per member: spreading a wide array into `push` would hit the
      // engine's argument limit.
      else if (isContainer(member)) pending.push(member);
    }
  }
  if (!replaces) return ok(value);

  // Pass 2: a shallow copy of each container, then each copy's strings
  // replaced and its container members pointed at their copies. Setting an
  // existing key keeps its position, and for an own `__proto__` key writes
  // the property rather than the prototype.
  const copies = new Map<Container, Container>(
    [...containers].map((source) => [
      source,
      Array.isArray(source) ? source.slice() : { ...source },
    ]),
  );
  for (const copy of copies.values()) {
    for (const [key, member] of Object.entries(copy)) {
      if (typeof member === "string") Reflect.set(copy, key, textWithoutNul(member));
      else if (isContainer(member)) Reflect.set(copy, key, copies.get(member));
    }
  }
  // Each copy keeps its source's shape, strings mapped to strings.
  return ok(copies.get(value) as T);
}
