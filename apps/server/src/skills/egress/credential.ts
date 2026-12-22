import { createHmac, timingSafeEqual } from "node:crypto";
import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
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

const WORD_CODES = "3[0-9]|[46][1-9a-fA-F]|[57][0-9aA]|5[fF]";
const HEX_DIGIT = `(?:[0-9a-f]|${encoded("3[0-9]|6[1-6]")})`;
const BASE64URL = `(?:[\\w-]|${encoded(`${WORD_CODES}|2[dD]`)})+`;
const BASE64 = `(?:[\\w+/]|${encoded(`${WORD_CODES}|2[bBfF]`)})+(?:=|${encoded("3[dD]")})*`;
const UUID = [8, 4, 4, 4, 12].map((digits) => `${HEX_DIGIT}{${digits}}`).join(anySpelling("-"));

/**
 * Every form a credential is written in: itself, a proxy URL's password and a
 * `Proxy-Authorization`'s payload, percent-encoded in whole or in part. The
 * last two open with the encoding of a fixed text, cut to the characters that
 * text alone decides.
 */
const CREDENTIAL_FORMS = new RegExp(
  EGRESS_CLASSES.flatMap((credentialClass) => {
    const password = encodedStart(`{"tags":["${credentialClass}.`, "base64url");
    const payload = encodedStart(`${METADATA_USER}:${password}`, "base64");
    const dot = anySpelling(".");
    return [
      `${anySpelling(credentialClass)}${dot}${UUID}${dot}${BASE64URL}`,
      `${anySpelling(password)}${BASE64URL}`,
      `${anySpelling(payload)}${BASE64}`,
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

/**
 * A JSON value with every egress credential in its strings and keys masked.
 * A key whose masked name the object has already gets a number after it, as in
 * `[egress credential] (2)`, so every entry stays. It keeps a stack of its own,
 * since a skill decides how deep the value goes.
 */
export function redactEgressCredentialsIn(value: unknown): unknown {
  let result: unknown;
  const pending = [
    {
      value,
      put: (masked: unknown): void => {
        result = masked;
      },
    },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { value: found, put } = next;
    if (typeof found === "string") {
      put(redactEgressCredentials(found));
    } else if (Array.isArray(found)) {
      const masked: unknown[] = [];
      put(masked);
      for (const [index, entry] of found.entries()) {
        masked.push(undefined);
        pending.push({
          value: entry,
          put: (maskedEntry) => {
            masked[index] = maskedEntry;
          },
        });
      }
    } else if (typeof found === "object" && found !== null) {
      const entries = R.zip(maskedNames(Object.keys(found)), Object.values(found));
      // Every key first, so that they keep their order and `__proto__` is a key like any other.
      const masked = Object.fromEntries(entries.map(([name]): [string, unknown] => [name, null]));
      put(masked);
      for (const [name, entry] of entries) {
        pending.push({
          value: entry,
          put: (maskedEntry) => {
            masked[name] = maskedEntry;
          },
        });
      }
    } else {
      put(found);
    }
  }
  return result;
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
