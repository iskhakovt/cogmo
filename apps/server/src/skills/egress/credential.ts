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

/**
 * Every form a credential is written in: itself, a proxy URL's password and a
 * `Proxy-Authorization`'s payload. The last two open with the encoding of a
 * fixed text, cut to the characters that text alone decides.
 */
const UUID_FORM = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const CREDENTIAL_FORMS = new RegExp(
  [
    `(?:${RUN_EGRESS_CLASSES.join("|")})\\.${UUID_FORM}\\.[\\w-]+`,
    `(?:${REGISTER_EGRESS_CLASSES.join("|")})\\.${REGISTER_SUBJECT}\\.${UUID_FORM}\\.\\w+\\.[\\w-]+`,
    `${encodedStart('{"tags":["', "base64url")}[\\w-]+`,
    `${encodedStart(`${METADATA_USER}:`, "base64")}[\\w+/]+=*`,
  ].join("|"),
  "g",
);

function encodedStart(text: string, encoding: "base64" | "base64url"): string {
  const encoded = Buffer.from(text).toString(encoding).replaceAll("=", "");
  return encoded.slice(0, Math.floor((Buffer.byteLength(text) * 8) / 6));
}

/** `text` with every egress credential in it masked, whosever it is. */
export function redactEgressCredentials(text: string): string {
  return text.replace(CREDENTIAL_FORMS, "[egress credential]");
}

/**
 * A JSON value with every egress credential in it masked, keys included. It is
 * masked as its text: neither a credential nor its mask has a character JSON escapes.
 */
export function redactEgressCredentialsIn(value: unknown): unknown {
  return value === undefined
    ? undefined
    : JSON.parse(redactEgressCredentials(JSON.stringify(value)));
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
