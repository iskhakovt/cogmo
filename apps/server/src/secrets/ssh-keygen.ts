/**
 * Generation of the SSH key that signs the coding pipeline's commits
 * (`gpg.format=ssh`), for the GitHub identity bundle. The encoding is written
 * here because the app image's own `ssh-keygen` has no hybrid type.
 */

import { createHash, generateKeyPairSync, type KeyObject, randomBytes } from "node:crypto";
import { match } from "ts-pattern";

/** The key types setup can generate, the default first. */
export const SIGNING_KEY_TYPES = [
  "ecdsa-p384",
  "ecdsa-p521",
  "rsa-4096",
  "mldsa44-ed25519",
] as const;
export type SigningKeyType = (typeof SIGNING_KEY_TYPES)[number];

export const DEFAULT_SIGNING_KEY_TYPE: SigningKeyType = "ecdsa-p384";

/** The hybrid's OpenSSH name, the first word of its public key. */
export const MLDSA44_ED25519 = "ssh-mldsa44-ed25519";

const MLDSA44_ED25519_NOTICE =
  "GitHub doesn't accept ssh-mldsa44-ed25519 keys yet, so commits signed with this one show as unverified until it does. " +
  "A repo with a task image of its own needs OpenSSH 10.6 or later in it.";

/** What the operator is told of a type GitHub does not accept; null for one it does. */
export function signingKeyNotice(type: SigningKeyType): string | null {
  return type === "mldsa44-ed25519" ? MLDSA44_ED25519_NOTICE : null;
}

export interface SshKeyPair {
  /** OpenSSH-armored private key, ready to write to disk for `user.signingkey`. */
  privateKey: string;
  /** Single-line `<type> AAAA... <comment>` form, ready to paste into github.com/settings/ssh/new. */
  publicKey: string;
  /** `SHA256:...` fingerprint matching `ssh-keygen -lf <pub>`. */
  fingerprint: string;
}

/** Generate a fresh keypair; `comment` is the trailing field of the public-key line. */
export function generateSshKeyPair(type: SigningKeyType, comment: string): SshKeyPair {
  const { name, publicFields, privateFields } = match(type)
    .with("ecdsa-p384", () => ecdsaKey("nistp384", "P-384"))
    .with("ecdsa-p521", () => ecdsaKey("nistp521", "P-521"))
    .with("rsa-4096", rsaKey)
    .with("mldsa44-ed25519", mldsa44Ed25519Key)
    .exhaustive();
  const blob = Buffer.concat([sshString(name), ...publicFields]);
  return {
    privateKey: openSshPrivateKey(blob, [sshString(name), ...privateFields]),
    publicKey: `${name} ${blob.toString("base64")} ${comment}`,
    fingerprint: `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`,
  };
}

/** A key's fields after its name, in SSH wire format. */
interface KeyFields {
  name: string;
  publicFields: ReadonlyArray<Buffer>;
  privateFields: ReadonlyArray<Buffer>;
}

/** Public fields: RFC 5656 §3.1. */
function ecdsaKey(curve: string, namedCurve: string): KeyFields {
  const pair = generateKeyPairSync("ec", { namedCurve });
  const publicFields = [sshString(curve), sshString(rawPublic(pair))];
  return {
    name: `ecdsa-sha2-${curve}`,
    publicFields,
    privateFields: [...publicFields, mpint(pair.privateKey.export({ format: "jwk" }).d)],
  };
}

/** Public fields: RFC 4253 §6.6. The name says nothing of the hash: `ssh-keygen -Y sign` uses SHA-512. */
function rsaKey(): KeyFields {
  const pair = generateKeyPairSync("rsa", { modulusLength: 4096 });
  const { n, e, d, qi, p, q } = pair.privateKey.export({ format: "jwk" });
  return {
    name: "ssh-rsa",
    publicFields: [e, n].map(mpint),
    privateFields: [n, e, d, qi, p, q].map(mpint),
  };
}

/**
 * draft-ietf-sshm-composite-sigs-04 §4.1: both public keys, and both private
 * seeds, concatenated with ML-DSA's first.
 */
function mldsa44Ed25519Key(): KeyFields {
  const mldsa = generateKeyPairSync("ml-dsa-44");
  const ed25519 = generateKeyPairSync("ed25519");
  const publicFields = [sshString(Buffer.concat([rawPublic(mldsa), rawPublic(ed25519)]))];
  const seeds = Buffer.concat([
    mldsa.privateKey.export({ format: "raw-seed" }),
    ed25519.privateKey.export({ format: "raw-private" }),
  ]);
  return {
    name: MLDSA44_ED25519,
    publicFields,
    privateFields: [...publicFields, sshString(seeds)],
  };
}

/**
 * An unencrypted `openssh-key-v1` file of one key (OpenSSH's `PROTOCOL.key`),
 * its comment empty. `ssh-keygen` signs from it with no `.pub` beside it,
 * which it doesn't from PKCS#8.
 */
function openSshPrivateKey(publicBlob: Buffer, privateFields: ReadonlyArray<Buffer>): string {
  const check = randomBytes(4);
  const body = Buffer.concat([check, check, ...privateFields, sshString("")]);
  // Padded with 1, 2, 3, … to the 8-byte block of the `none` cipher.
  const padding = Buffer.from(Array.from({ length: -body.length & 7 }, (_, i) => i + 1));
  const file = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    sshString("none"),
    sshString("none"),
    sshString(""),
    uint32(1),
    sshString(publicBlob),
    sshString(Buffer.concat([body, padding])),
  ]);
  return [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    ...(file.toString("base64").match(/.{1,70}/g) ?? []),
    "-----END OPENSSH PRIVATE KEY-----",
    "",
  ].join("\n");
}

function rawPublic(pair: { publicKey: KeyObject }): Buffer {
  return pair.publicKey.export({ format: "raw-public" });
}

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

/** RFC 4251 §5 `string`: a length, then the bytes. */
function sshString(value: string | Buffer): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([uint32(bytes.length), bytes]);
}

/** RFC 4251 §5 `mpint` of a JWK's positive integer: no leading zeros, but one ahead of a set top bit. */
function mpint(base64url: string | undefined): Buffer {
  if (base64url === undefined) throw new Error("the generated key's JWK lacks a field");
  const bytes = Buffer.from(base64url, "base64url");
  const start = bytes.findIndex((byte) => byte !== 0);
  const magnitude = bytes.subarray(start);
  return sshString(
    (magnitude[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.alloc(1), magnitude]) : magnitude,
  );
}
