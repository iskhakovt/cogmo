import { createHash } from "node:crypto";
import { types } from "node:util";
import canonicalize from "canonicalize";
import * as R from "remeda";

/**
 * Escape marker for the encodings {@link toCanonicalizable} substitutes.
 *
 * U+FFFD is doubled wherever it already occurs in the input, which makes the
 * escape alphabet prefix-free: a single U+FFFD in the output always opens an
 * escape, a doubled one always denotes the literal character. The whole
 * substitution is therefore injective — distinct inputs stay distinct, which
 * is the property every digest over it depends on.
 */
const ESCAPE = "�";

/** Single-key wrappers standing in for values RFC 8785 cannot express. */
const NON_FINITE_KEY = `${ESCAPE}non-finite`;
const CIRCULAR_KEY = `${ESCAPE}circular`;

/** Any surrogate code unit or a literal U+FFFD — a cheap "might need escaping" test. */
const NEEDS_ESCAPE = /[\uD800-\uDFFF�]/;

/** A high surrogate with no low after it, or a low surrogate with no high before it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Encode lone surrogates so the result is well-formed without merging
 * distinct inputs. Each unpaired code unit becomes `ESCAPE` plus its four hex
 * digits; pre-existing U+FFFD is doubled first so the two cases never alias.
 * Well-formed surrogate pairs pass through untouched.
 */
function escapeIllFormed(s: string): string {
  if (!NEEDS_ESCAPE.test(s)) return s;
  return s
    .replaceAll(ESCAPE, ESCAPE + ESCAPE)
    .replace(LONE_SURROGATE, (cu) => `${ESCAPE}${cu.charCodeAt(0).toString(16)}`);
}

/**
 * Rewrite a value into the subset `canonicalize` accepts.
 *
 * RFC 8785 has no encoding for three things a model-written value can carry,
 * and `canonicalize` throws on each: ill-formed strings, non-finite numbers
 * (`JSON.parse('{"n":1e999}')` yields `Infinity` from perfectly valid JSON
 * text), and reference cycles. Each case gets a deterministic stand-in
 * instead, so hashing a value never aborts the caller.
 *
 * With the non-finite marker {@link canonicalJson} uses, the substitutions
 * are injective, and every escape is anchored on a lone
 * U+FFFD that {@link escapeIllFormed} guarantees cannot occur in a translated
 * string or key. Two consequences digests rely on: a 2-key object stays a
 * 2-key object, and the pre-pass never reorders anything, so `canonicalize`
 * still sorts the same key set regardless of emission order.
 *
 * Only arrays and plain objects are walked. Anything else with a `toJSON`
 * reaches `canonicalize` untouched and takes its own path there.
 *
 * The walk is iterative, as `canonicalize`'s is, so no depth of nesting
 * overflows the call stack: model output has no nesting limit, and a digest
 * must not depend on how much stack an invocation has left. It reads each
 * container as `Array.prototype.map` and `Object.entries` do, in the same
 * order, so the result is what the equivalent recursive map would build. An
 * array {@link mapsNatively} can't vouch for (a proxy, a subclass) goes
 * through its own `map`, recursing; parsed JSON never holds one.
 *
 * `nonFinite` is what a non-finite number becomes.
 */
function toCanonicalizable(value: unknown, nonFinite: (n: number) => unknown): unknown {
  return walk(value, new Set(), nonFinite);
}

/**
 * A container being walked. `next` yields its members in order, `put` records
 * the encoding of the member `next` yielded last, and `deliver` hands the
 * finished encoding to whatever holds the container.
 */
interface Frame {
  readonly source: object;
  readonly next: () => { value: unknown } | undefined;
  readonly put: (encoded: unknown) => void;
  readonly finish: () => unknown;
  readonly deliver: (encoded: unknown) => void;
}

/**
 * `ancestors` holds each container while its frame is open, so only a
 * reference back up the current path reads as a cycle.
 */
function walk(value: unknown, ancestors: Set<object>, nonFinite: (n: number) => unknown): unknown {
  const stack: Frame[] = [];
  const visit = (member: unknown, deliver: (encoded: unknown) => void): void => {
    if (typeof member === "string") deliver(escapeIllFormed(member));
    else if (typeof member === "number" && !Number.isFinite(member)) deliver(nonFinite(member));
    else if (member === null || typeof member !== "object") deliver(member);
    else if (Array.isArray(member)) {
      if (ancestors.has(member)) deliver({ [CIRCULAR_KEY]: true });
      else if (mapsNatively(member))
        defineSlot(stack, stack.length, arrayFrame(member, ancestors, deliver));
      else deliver(mapOwn(member, ancestors, nonFinite));
    } else if (R.isPlainObject(member)) {
      if (ancestors.has(member)) deliver({ [CIRCULAR_KEY]: true });
      else defineSlot(stack, stack.length, objectFrame(member, ancestors, deliver));
    } else deliver(member);
  };

  let encoded: unknown;
  visit(value, (v) => {
    encoded = v;
  });
  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const member = frame.next();
    if (member !== undefined) {
      visit(member.value, frame.put);
      continue;
    }
    stack.pop();
    ancestors.delete(frame.source);
    frame.deliver(frame.finish());
  }
  return encoded;
}

/**
 * Whether `value.map` is the built-in on a plain array, so {@link arrayFrame}
 * reproduces it: no proxy, subclass, or own `map` or `constructor`.
 */
function mapsNatively(value: unknown[]): boolean {
  return (
    !types.isProxy(value) &&
    Object.getPrototypeOf(value) === Array.prototype &&
    !Object.hasOwn(value, "map") &&
    !Object.hasOwn(value, "constructor")
  );
}

/**
 * `array.map` over its members, for an array whose `map` the frames can't
 * reproduce. A member that is another such array recurses here directly, so
 * a level costs the stack one level of a plain recursive map does.
 */
function mapOwn(
  array: unknown[],
  ancestors: Set<object>,
  nonFinite: (n: number) => unknown,
): unknown {
  ancestors.add(array);
  const mapped = array.map((m) =>
    isUnwalkableArray(m, ancestors)
      ? mapOwn(m, ancestors, nonFinite)
      : walk(m, ancestors, nonFinite),
  );
  ancestors.delete(array);
  return mapped;
}

/** An array outside `ancestors` that {@link mapsNatively} can't vouch for. */
function isUnwalkableArray(value: unknown, ancestors: ReadonlySet<object>): value is unknown[] {
  return (
    value !== null &&
    typeof value === "object" &&
    Array.isArray(value) &&
    !ancestors.has(value) &&
    !mapsNatively(value)
  );
}

/**
 * Sets `array[index]` as an own data property, as `map` and `Object.entries`
 * build theirs, so an accessor `Array.prototype` holds at that index is never
 * called.
 */
function defineSlot(array: unknown[], index: number, value: unknown): void {
  Object.defineProperty(array, index, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** An array read as `Array.prototype.map` reads it: length once, absent indices left as holes. */
function arrayFrame(
  source: unknown[],
  ancestors: Set<object>,
  deliver: (encoded: unknown) => void,
): Frame {
  ancestors.add(source);
  const length = source.length;
  const encoded: unknown[] = new Array(length);
  let index = 0;
  let slot = 0;
  return {
    source,
    next: () => {
      while (index < length) {
        const k = index++;
        if (k in source) {
          slot = k;
          return { value: source[k] };
        }
      }
      return undefined;
    },
    put: (v) => {
      defineSlot(encoded, slot, v);
    },
    finish: () => encoded,
    deliver,
  };
}

/** A plain object read through one `Object.entries` snapshot, each key escaped as it is reached. */
function objectFrame(
  source: Record<PropertyKey, unknown>,
  ancestors: Set<object>,
  deliver: (encoded: unknown) => void,
): Frame {
  ancestors.add(source);
  const entries = Object.entries(source);
  const encoded: [string, unknown][] = [];
  let index = 0;
  let key = "";
  return {
    source,
    next: () => {
      if (index >= entries.length) return undefined;
      const entry = entries[index++];
      if (entry === undefined) return undefined;
      key = escapeIllFormed(entry[0]);
      return { value: entry[1] };
    },
    put: (v) => {
      defineSlot(encoded, encoded.length, [key, v]);
    },
    finish: () => Object.fromEntries(encoded),
    deliver,
  };
}

/**
 * Stand-in hash input for a value no encoder could render: one holding a
 * `BigInt`, a throwing `toJSON` or an ill-formed `toJSON` result. Distinct
 * unencodable inputs share it and compare equal; for tool arguments that can
 * only inflate Class D's counters for repeated calls to the *same* tool, which
 * the loop's side-effect gate and iteration cap bound; for a transcript head,
 * an edit inside such a message goes unseen. The alternative, propagating the
 * throw, ends the turn outright.
 */
const UNENCODABLE_ARGS = `${ESCAPE}unencodable`;

/**
 * Total canonical-JSON encoding for hashing. Wraps the `canonicalize` library
 * (RFC 8785 JSON Canonicalization Scheme) — sorted object keys at every depth,
 * arrays preserve order — behind {@link toCanonicalizable}, which
 * pre-translates the values RFC 8785 cannot express.
 *
 * Never throws. `canonicalize` returns `undefined` for top-level `undefined` /
 * function / symbol input; the catch covers whatever the library rejects that
 * the pre-pass doesn't anticipate (a `BigInt`, a throwing `toJSON`). Both land
 * on {@link UNENCODABLE_ARGS}.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, (n) => ({ [NON_FINITE_KEY]: String(n) }));
}

/**
 * {@link canonicalJson} of `value` as JSON sends it: a non-finite number,
 * which `JSON.stringify` writes as `null`, is `null`, so a value held in memory
 * and the same value reloaded from a memo or a row encode the same.
 */
export function canonicalJsonAsSent(value: unknown): string {
  return encode(value, () => null);
}

function encode(value: unknown, nonFinite: (n: number) => unknown): string {
  try {
    return canonicalize(toCanonicalizable(value, nonFinite)) ?? UNENCODABLE_ARGS;
  } catch {
    return UNENCODABLE_ARGS;
  }
}

/** The SHA-256 of `s`'s UTF-8 bytes, as lowercase hex. */
export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}
