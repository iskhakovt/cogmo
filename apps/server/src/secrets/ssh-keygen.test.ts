import { execFile } from "node:child_process";
import { createPublicKey, type webcrypto } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectDefined } from "../test/assertions.js";
import { generateSshKeyPair, type SshKeyPair } from "./ssh-keygen.js";

const execFileP = promisify(execFile);
const sshKeygen = async (...args: string[]) => (await execFileP("ssh-keygen", args)).stdout.trim();

const blobOf = (pair: SshKeyPair) =>
  Buffer.from(expectDefined(pair.publicKey.split(" ")[1], "the blob"), "base64");

/** The length-prefixed fields of an SSH wire-format value. */
function fields(bytes: Buffer): Buffer[] {
  if (bytes.length === 0) return [];
  const end = 4 + bytes.readUInt32BE(0);
  return [bytes.subarray(4, end), ...fields(bytes.subarray(end))];
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cogmo-ssh-keygen-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("generateSshKeyPair", () => {
  it.each([
    { type: "ecdsa-p384", name: "ecdsa-sha2-nistp384", reads: /^384 .*\(ECDSA\)$/ },
    { type: "ecdsa-p521", name: "ecdsa-sha2-nistp521", reads: /^521 .*\(ECDSA\)$/ },
    { type: "rsa-4096", name: "ssh-rsa", reads: /^4096 .*\(RSA\)$/ },
  ] as const)("makes a $type key the real ssh-keygen reads", async ({ type, name, reads }) => {
    const pair = generateSshKeyPair(type, "cogmo-bot@host");
    const path = join(dir, type);
    writeFileSync(path, pair.privateKey, { mode: 0o600 });
    writeFileSync(`${path}.pub`, `${pair.publicKey}\n`);

    expect(pair.publicKey.split(" ")).toEqual([name, expect.any(String), "cogmo-bot@host"]);
    const listed = await sshKeygen("-l", "-f", `${path}.pub`);
    expect(listed).toMatch(reads);
    expect(listed.split(" ")[1]).toBe(pair.fingerprint);
    // The private half alone yields the same public key.
    expect((await sshKeygen("-y", "-f", path)).split(" ").slice(0, 2)).toEqual(
      pair.publicKey.split(" ").slice(0, 2),
    );
  });

  // The container suite gives one to an OpenSSH that knows the type
  // (`verify-sessions.container.integration.test.ts`); a host's may not.
  it("lays a mldsa44-ed25519 key out as the composite-signature draft says", () => {
    const pair = generateSshKeyPair("mldsa44-ed25519", "cogmo-bot@host");
    const file = Buffer.from(pair.privateKey.replace(/-----.*-----|\n/g, ""), "base64");
    const magic = "openssh-key-v1\0";
    expect(file.subarray(0, magic.length).toString()).toBe(magic);
    // cipher, kdf, kdf options, then the key count.
    const unencrypted = Buffer.from("\0\0\0\x04none\0\0\0\x04none\0\0\0\0\0\0\0\x01", "latin1");
    const keysAt = magic.length + unencrypted.length;
    expect(file.subarray(magic.length, keysAt)).toEqual(unencrypted);
    const [blob, secret] = fields(file.subarray(keysAt));

    expect(blob).toEqual(blobOf(pair));
    const [name, publicKeys] = fields(blobOf(pair));
    expect(name?.toString()).toBe("ssh-mldsa44-ed25519");
    expect(publicKeys).toHaveLength(1312 + 32);

    const body = expectDefined(secret, "the private section");
    expect(body.length % 8).toBe(0);
    expect(body.subarray(0, 4)).toEqual(body.subarray(4, 8));
    const privateAt = 8 + blobOf(pair).length;
    expect(body.subarray(8, privateAt)).toEqual(blobOf(pair));
    expect(body.readUInt32BE(privateAt)).toBe(64);
    const seeds = body.subarray(privateAt + 4, privateAt + 68);

    const publicOf = (jwk: webcrypto.JsonWebKey & { pub?: string; priv?: string }) =>
      createPublicKey({ key: jwk, format: "jwk" }).export({ format: "raw-public" });
    const keys = expectDefined(publicKeys, "the public keys");
    const b64 = (bytes: Buffer) => bytes.toString("base64url");
    const mldsa = {
      kty: "AKP",
      alg: "ML-DSA-44",
      pub: b64(keys.subarray(0, 1312)),
      priv: b64(seeds.subarray(0, 32)),
    };
    const ed25519 = {
      kty: "OKP",
      crv: "Ed25519",
      x: b64(keys.subarray(1312)),
      d: b64(seeds.subarray(32)),
    };
    expect(publicOf(mldsa)).toEqual(keys.subarray(0, 1312));
    expect(publicOf(ed25519)).toEqual(keys.subarray(1312));
  });

  // Every other private number has its top bit set, and OpenSSH refuses one
  // without the zero byte ahead of it.
  it("encodes every private number as OpenSSH reads it", async () => {
    for (const i of Array.from({ length: 8 }).keys()) {
      const pair = generateSshKeyPair("ecdsa-p384", "c");
      const path = join(dir, `number-${i}`);
      writeFileSync(path, pair.privateKey, { mode: 0o600 });
      expect((await sshKeygen("-y", "-f", path)).split(" ")[1]).toBe(pair.publicKey.split(" ")[1]);
    }
  });

  it("makes a fresh key on each call", () => {
    const a = generateSshKeyPair("ecdsa-p384", "c");
    const b = generateSshKeyPair("ecdsa-p384", "c");
    expect(a.publicKey).not.toBe(b.publicKey);
    expect(a.privateKey).not.toBe(b.privateKey);
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });
});
