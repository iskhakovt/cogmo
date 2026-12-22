import { createHmac, timingSafeEqual } from "node:crypto";
import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { z } from "zod";
import type { SkillRegisterPhase } from "../store/egress.js";

/**
 * The egress credential: `<class>.<subject fields>.<mac>`, the MAC over
 * everything before it (design/skills.md → Egress proxy → Per-run identity).
 * It names a durable subject and nothing stores it.
 */

/** `run`: a run's skill. `populate`: the install of its dependencies, before it is dispatched. */
export const RUN_EGRESS_CLASSES = ["run", "populate"] as const;

/**
 * A register's: `verify_install` its lockfile compile and install,
 * `verify_code` its sessions that run the skill's code.
 */
export const REGISTER_EGRESS_CLASSES = ["verify_install", "verify_code"] as const;
type RegisterEgressClass = (typeof REGISTER_EGRESS_CLASSES)[number];

/** The phase of a register's session at which each class is admitted, which its credential names. */
export const REGISTER_PHASE_OF = {
  verify_install: "register_install",
  verify_code: "register_code",
} as const satisfies Readonly<Record<RegisterEgressClass, SkillRegisterPhase>>;

/** What a credential speaks for: a run, or a register's session. */
export type EgressSubject =
  | { class: (typeof RUN_EGRESS_CLASSES)[number]; runId: string }
  | { class: RegisterEgressClass; registerSessionId: string };

/** mockttp's prefix on a tag that came from `Proxy-Authorization`. */
const METADATA_TAG = "socket-metadata:";
const METADATA_USER = "metadata";

/** The kind of subject a register's credential names; a draft's attempt is another. */
const REGISTER_SUBJECT = "register";

const RunFieldsSchema = z.tuple([z.enum(RUN_EGRESS_CLASSES), z.uuid()]);
const RegisterFieldsSchema = z.tuple([
  z.enum(REGISTER_EGRESS_CLASSES),
  z.literal(REGISTER_SUBJECT),
  z.uuid(),
  z.string(),
]);
const MetadataSchema = z.strictObject({ tags: z.tuple([z.string()]) });

function macOf(key: Uint8Array, claim: string): Buffer {
  return createHmac("sha256", key).update(claim).digest();
}

/** What the MAC covers: the class and its subject's fields. */
function claimOf(subject: EgressSubject): string {
  return match(subject)
    .with({ class: P.union(...RUN_EGRESS_CLASSES) }, (run) => `${run.class}.${run.runId}`)
    .with(
      { class: P.union(...REGISTER_EGRESS_CLASSES) },
      (register) =>
        `${register.class}.${REGISTER_SUBJECT}.${register.registerSessionId}.${REGISTER_PHASE_OF[register.class]}`,
    )
    .exhaustive();
}

/** The subject `fields` spell, or null when they spell none. */
function subjectOf(fields: ReadonlyArray<string>): EgressSubject | null {
  const run = RunFieldsSchema.safeParse(fields);
  if (run.success) return { class: run.data[0], runId: run.data[1] };
  const register = RegisterFieldsSchema.safeParse(fields);
  if (!register.success) return null;
  const [registerClass, , registerSessionId, phase] = register.data;
  return phase === REGISTER_PHASE_OF[registerClass]
    ? { class: registerClass, registerSessionId }
    : null;
}

export function mintEgressCredential(key: Uint8Array, subject: EgressSubject): string {
  const claim = claimOf(subject);
  return `${claim}.${macOf(key, claim).toString("base64url")}`;
}

/** The subject `credential` names, once its MAC verifies for the class it claims. */
export function verifyEgressCredential(
  key: Uint8Array,
  credential: string,
): Result<EgressSubject, "invalid"> {
  const fields = credential.split(".");
  const mac = fields.pop();
  const subject = subjectOf(fields);
  if (subject === null || mac === undefined) return err("invalid");
  const expected = macOf(key, claimOf(subject));
  const given = Buffer.from(mac, "base64url");
  // Compared re-encoded too: base64url decoding skips characters outside its
  // alphabet, and one subject has one credential.
  if (given.length !== expected.length || given.toString("base64url") !== mac) {
    return err("invalid");
  }
  return timingSafeEqual(given, expected) ? ok(subject) : err("invalid");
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

/** Hides one credential in text that a holder of it wrote. */
export interface EgressMask {
  /** `text` with the credential masked. */
  text(text: string): string;
  /**
   * A JSON value with the credential masked in its strings and keys. A key
   * whose masked name the object has already gets a number after it, as in
   * `[egress credential] (2)`, so every entry stays.
   */
  json(value: unknown): unknown;
}

/** `text`, each of its characters as itself or percent-encoded, however many times over. */
function anySpelling(text: string): string {
  return Array.from(text, (character) => {
    const hex = character.charCodeAt(0).toString(16).padStart(2, "0");
    const code = hex.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
    return `(?:${RegExp.escape(character)}|%(?:25)*${code})`;
  }).join("");
}

/**
 * The mask for every form `credential` is written in: itself, a proxy URL's
 * password, and a `Proxy-Authorization`'s payload, with its padding or not.
 * It looks for these exact values and never for their shape, so nothing else
 * is masked and what stands beside one stays as it is.
 */
export function egressMask(credential: string): EgressMask {
  const password = metadataOf(credential);
  const payload = Buffer.from(`${METADATA_USER}:${password}`).toString("base64");
  const [unpadded = payload] = payload.split("=");
  const padding = anySpelling("=").concat(`{0,${payload.length - unpadded.length}}`);
  const forms = new RegExp(
    [anySpelling(credential), anySpelling(password), anySpelling(unpadded) + padding].join("|"),
    "g",
  );
  const mask = (text: string): string => text.replace(forms, "[egress credential]");
  return { text: mask, json: (value) => maskedJson(mask, value) };
}

/** A container being copied: the entries still to come start at `next`. */
interface MaskedCopy {
  entries: ReadonlyArray<unknown>;
  put(index: number, masked: unknown): void;
  next: number;
}

/**
 * `value` with `mask` applied to its strings and keys. A skill decides how deep
 * and how wide it goes, so it keeps a stack of its own, with one place per level.
 */
function maskedJson(mask: (text: string) => string, value: unknown): unknown {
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
      level.put(index, mask(entry));
    } else if (Array.isArray(entry)) {
      const masked: unknown[] = [];
      level.put(index, masked);
      open.push(copyInto(masked, entry));
    } else if (typeof entry === "object" && entry !== null) {
      const masked = {};
      level.put(index, masked);
      const names = maskedNames(mask, Object.keys(entry));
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
function maskedNames(mask: (text: string) => string, keys: ReadonlyArray<string>): string[] {
  const taken = new Set<string>();
  /** The last number tried after each name. */
  const numbers = new Map<string, number>();
  return keys.map((key) => {
    const name = mask(key);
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
