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

/**
 * Every form a credential is written in: itself, a proxy URL's password and a
 * `Proxy-Authorization`'s payload. The last two open with the encoding of a
 * fixed text, cut to the characters that text alone decides.
 */
const CREDENTIAL_FORMS = new RegExp(
  [
    `(?:${EGRESS_CLASSES.join("|")})\\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.[\\w-]+`,
    `${encodedStart('{"tags":["', "base64url")}[\\w-]+`,
    `${encodedStart(`${METADATA_USER}:`, "base64")}[\\w+/]+=*`,
  ].join("|"),
  "g",
);

function encodedStart(text: string, encoding: "base64" | "base64url"): string {
  const encoded = Buffer.from(text).toString(encoding).replaceAll("=", "");
  return encoded.slice(0, Math.floor((Buffer.byteLength(text) * 8) / 6));
}

/** `text` with every egress credential in it masked, whichever run's it is. */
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
