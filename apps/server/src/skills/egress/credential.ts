import { createHmac, timingSafeEqual } from "node:crypto";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

/**
 * The egress credential: `<class>.<subject fields>.<mac>`, the MAC over
 * everything before it (design/skills.md → Egress proxy → Per-run identity).
 * It names a durable subject and nothing stores it.
 */

/** `run`: a run's skill. `populate`: the install of its dependencies, before it is dispatched. */
export const EGRESS_CLASSES = ["run", "populate"] as const;
type EgressClass = (typeof EGRESS_CLASSES)[number];

/** What a credential speaks for. */
export interface EgressSubject {
  class: EgressClass;
  runId: string;
}

/** mockttp's prefix on a tag that came from `Proxy-Authorization`. */
const METADATA_TAG = "socket-metadata:";
const METADATA_USER = "metadata";

const ClassSchema = z.enum(EGRESS_CLASSES);
const MetadataSchema = z.strictObject({ tags: z.tuple([z.string()]) });

function macOf(key: Uint8Array, claim: string): Buffer {
  return createHmac("sha256", key).update(claim).digest();
}

export function mintEgressCredential(key: Uint8Array, subject: EgressSubject): string {
  const claim = `${subject.class}.${subject.runId}`;
  return `${claim}.${macOf(key, claim).toString("base64url")}`;
}

/** The subject `credential` names, once its MAC verifies for the class it claims. */
export function verifyEgressCredential(
  key: Uint8Array,
  credential: string,
): Result<EgressSubject, "invalid"> {
  const [claimedClass, runId, mac, ...rest] = credential.split(".");
  const subjectClass = ClassSchema.safeParse(claimedClass);
  if (!subjectClass.success || rest.length > 0 || mac === undefined) return err("invalid");
  if (!z.uuid().safeParse(runId).success || runId === undefined) return err("invalid");
  const expected = macOf(key, `${subjectClass.data}.${runId}`);
  const given = Buffer.from(mac, "base64url");
  // Compared re-encoded too: base64url decoding skips characters outside its
  // alphabet, and one subject has one credential.
  if (given.length !== expected.length || given.toString("base64url") !== mac) {
    return err("invalid");
  }
  return timingSafeEqual(given, expected)
    ? ok({ class: subjectClass.data, runId })
    : err("invalid");
}

function metadataOf(credential: string): string {
  return Buffer.from(JSON.stringify({ tags: [credential] })).toString("base64url");
}

/** The `Proxy-Authorization` that carries `credential`, in mockttp's metadata form. */
export function proxyAuthorization(credential: string): string {
  const userinfo = `${METADATA_USER}:${metadataOf(credential)}`;
  return `Basic ${Buffer.from(userinfo).toString("base64")}`;
}

/** The proxy at the loopback `port`, whose clients then send `proxyAuthorization(credential)`. */
export function proxyUrl(credential: string, port: number): string {
  return `http://${METADATA_USER}:${metadataOf(credential)}@127.0.0.1:${port}`;
}

/** `code`, a hex-digit pattern, percent-encoded however many times over. */
const encoded = (code: string): string => `%(?:25)*(?:${code})`;

/** `text` with any of its characters percent-encoded. */
function anySpelling(text: string): string {
  return Array.from(text, (character) => {
    const hex = character.charCodeAt(0).toString(16).padStart(2, "0");
    const code = hex.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
    return `(?:${RegExp.escape(character)}|${encoded(code)})`;
  }).join("");
}

/** An HMAC-SHA256's 32 bytes in base64url. */
const MAC_LENGTH = 43;
const WORD_CODES = "3[0-9]|[46][1-9a-fA-F]|[57][0-9aA]|5[fF]";
const HEX_DIGIT = `(?:[0-9a-f]|${encoded("3[0-9]|6[1-6]")})`;
const BASE64URL = `(?:[\\w-]|${encoded(`${WORD_CODES}|2[dD]`)})`;
const BASE64 = `(?:[\\w+/]|${encoded(`${WORD_CODES}|2[bBfF]`)})`;
const PADDING = `(?:=|${encoded("3[dD]")})`;
const UUID = [8, 4, 4, 4, 12].map((digits) => `${HEX_DIGIT}{${digits}}`).join(anySpelling("-"));

/**
 * Every form a credential is written in: itself, a proxy URL's password and a
 * `Proxy-Authorization`'s payload, percent-encoded in whole or in part. The
 * last two open with the encoding of a fixed text, cut to the characters that
 * text alone decides. Each is matched at its exact length, which its class
 * decides: what follows a credential may be another, or a secret of the run.
 */
const CREDENTIAL_FORMS = new RegExp(
  EGRESS_CLASSES.flatMap((credentialClass) => {
    const sample = `${credentialClass}.${"0".repeat(36)}.${"A".repeat(MAC_LENGTH)}`;
    const password = encodedStart(`{"tags":["${credentialClass}.`, "base64url");
    const payload = encodedStart(`${METADATA_USER}:${password}`, "base64");
    const wholePassword = metadataOf(sample);
    const wholePayload = Buffer.from(`${METADATA_USER}:${wholePassword}`).toString("base64");
    const padding = wholePayload.length - wholePayload.replaceAll("=", "").length;
    const dot = anySpelling(".");
    return [
      `${anySpelling(credentialClass)}${dot}${UUID}${dot}${BASE64URL}{${MAC_LENGTH}}`,
      `${anySpelling(password)}${BASE64URL}{${wholePassword.length - password.length}}`,
      `${anySpelling(payload)}${BASE64}{${wholePayload.length - padding - payload.length}}${PADDING}{0,${padding}}`,
    ];
  }).join("|"),
  "g",
);

function encodedStart(text: string, encoding: "base64" | "base64url"): string {
  const whole = Buffer.from(text).toString(encoding).replaceAll("=", "");
  return whole.slice(0, Math.floor((Buffer.byteLength(text) * 8) / 6));
}

/** `text` with every egress credential in it masked, whichever run's it is. */
export function redactEgressCredentials(text: string): string {
  return text.replace(CREDENTIAL_FORMS, "[egress credential]");
}

/** A container being copied: the entries still to come start at `next`. */
interface MaskedCopy {
  entries: ReadonlyArray<unknown>;
  put(index: number, masked: unknown): void;
  next: number;
}

/**
 * A JSON value with every egress credential in its strings and keys masked.
 * A key whose masked name the object has already gets a number after it, as in
 * `[egress credential] (2)`, so every entry stays. A skill decides how deep and
 * how wide the value goes, so it keeps a stack of its own, with one place per
 * level.
 */
export function redactEgressCredentialsIn(value: unknown): unknown {
  const whole: unknown[] = [];
  const open: MaskedCopy[] = [copyInto(whole, [value])];
  for (let level = open.at(-1); level !== undefined; level = open.at(-1)) {
    const index = level.next;
    if (index === level.entries.length) {
      open.pop();
      continue;
    }
    level.next += 1;
    const entry = level.entries[index];
    if (typeof entry === "string") {
      level.put(index, redactEgressCredentials(entry));
    } else if (Array.isArray(entry)) {
      const masked: unknown[] = [];
      level.put(index, masked);
      open.push(copyInto(masked, entry));
    } else if (typeof entry === "object" && entry !== null) {
      const masked = {};
      level.put(index, masked);
      const names = maskedNames(Object.keys(entry));
      open.push({
        entries: Object.values(entry),
        // Defined, not assigned, so that `__proto__` is a key like any other.
        put: (at, maskedEntry) => {
          Object.defineProperty(masked, names[at] ?? "", {
            value: maskedEntry,
            configurable: true,
            enumerable: true,
            writable: true,
          });
        },
        next: 0,
      });
    } else {
      level.put(index, entry);
    }
  }
  return whole[0];
}

function copyInto(target: unknown[], entries: ReadonlyArray<unknown>): MaskedCopy {
  return { entries, put: (_index, masked) => target.push(masked), next: 0 };
}

/** Each of an object's keys masked, no two the same. */
function maskedNames(keys: ReadonlyArray<string>): string[] {
  const taken = new Set<string>();
  /** The last number tried after each name. */
  const numbers = new Map<string, number>();
  return keys.map((key) => {
    const name = redactEgressCredentials(key);
    let free = name;
    while (taken.has(free)) {
      const number = (numbers.get(name) ?? 1) + 1;
      numbers.set(name, number);
      free = `${name} (${number})`;
    }
    taken.add(free);
    return free;
  });
}

/** The credential in a `Proxy-Authorization` value of exactly `proxyAuthorization`'s form. */
export function credentialOfAuthorization(value: string): string | null {
  const basic = /^Basic +(\S+)$/i.exec(value.trim())?.[1];
  if (basic === undefined) return null;
  const [user, metadata, ...rest] = Buffer.from(basic, "base64").toString("utf8").split(":");
  if (user !== METADATA_USER || metadata === undefined || rest.length > 0) return null;
  try {
    const parsed = MetadataSchema.safeParse(
      JSON.parse(Buffer.from(metadata, "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data.tags[0] : null;
  } catch {
    // Not JSON, so not a credential.
    return null;
  }
}

/** The credential of a request mockttp tagged, or null for none or more than one. */
export function credentialOfTags(tags: ReadonlyArray<string>): string | null {
  const [tag, ...others] = tags.filter((t) => t.startsWith(METADATA_TAG));
  return tag === undefined || others.length > 0 ? null : tag.slice(METADATA_TAG.length);
}
