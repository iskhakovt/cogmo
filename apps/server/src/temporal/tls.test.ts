import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { expectDefined } from "../test/assertions.js";
import {
  describeTemporalTlsError,
  type ReadFile,
  refineTemporalTlsEnv,
  type TemporalTlsEnv,
  temporalTlsEnvFields,
  temporalTlsOptions,
} from "./tls.js";

const CERTIFICATE = Buffer.from("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
const KEY = Buffer.from(
  generateKeyPairSync("ec", { namedCurve: "P-256" })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString(),
);

/** A read over an in-memory directory; a path it doesn't hold fails like `readFileSync`. */
function files(contents: Record<string, Uint8Array>): ReadFile {
  return (path) => {
    const bytes = contents[path];
    if (bytes === undefined) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    return bytes;
  };
}

const MTLS_FILES = files({
  "/tls/ca.pem": CERTIFICATE,
  "/tls/cert.pem": CERTIFICATE,
  "/tls/key.pem": KEY,
});

const MTLS: TemporalTlsEnv = {
  TEMPORAL_TLS: true,
  TEMPORAL_TLS_CA_FILE: "/tls/ca.pem",
  TEMPORAL_TLS_CERT_FILE: "/tls/cert.pem",
  TEMPORAL_TLS_KEY_FILE: "/tls/key.pem",
  TEMPORAL_TLS_SERVER_NAME: "temporal.internal",
};

describe("temporalTlsOptions", () => {
  it("connects in plaintext when TLS is unset", () => {
    const options = temporalTlsOptions({ TEMPORAL_TLS: false }, files({}));

    expect(options._unsafeUnwrap()).toBeNull();
  });

  it("connects over TLS with the system's roots when only TEMPORAL_TLS is set", () => {
    const options = temporalTlsOptions({ TEMPORAL_TLS: true }, files({}));

    expect(options._unsafeUnwrap()).toEqual({});
  });

  it("maps mutual TLS to the CA, the client pair and the server name", () => {
    const options = temporalTlsOptions(MTLS, MTLS_FILES);

    expect(options._unsafeUnwrap()).toEqual({
      serverRootCACertificate: CERTIFICATE,
      clientCertPair: { crt: CERTIFICATE, key: KEY },
      serverNameOverride: "temporal.internal",
    });
  });

  it("refuses TLS settings with TLS off, naming them", () => {
    const options = temporalTlsOptions(
      { ...MTLS, TEMPORAL_TLS: false, TEMPORAL_TLS_SERVER_NAME: undefined },
      MTLS_FILES,
    );

    const error = options._unsafeUnwrapErr();
    expect(error).toEqual({
      kind: "tls_off",
      set: ["TEMPORAL_TLS_CA_FILE", "TEMPORAL_TLS_CERT_FILE", "TEMPORAL_TLS_KEY_FILE"],
    });
    expect(describeTemporalTlsError(error)).toMatch(/without TEMPORAL_TLS=true.*plaintext/);
  });

  it.each([
    ["TEMPORAL_TLS_KEY_FILE", { ...MTLS, TEMPORAL_TLS_KEY_FILE: undefined }],
    ["TEMPORAL_TLS_CERT_FILE", { ...MTLS, TEMPORAL_TLS_CERT_FILE: undefined }],
  ] as const)("refuses a client pair missing %s", (missing, env) => {
    const options = temporalTlsOptions(env, MTLS_FILES);

    expect(options._unsafeUnwrapErr()).toEqual({ kind: "half_pair", missing });
  });

  it.each(["TEMPORAL_TLS_CA_FILE", "TEMPORAL_TLS_CERT_FILE", "TEMPORAL_TLS_KEY_FILE"] as const)(
    "refuses a %s that can't be read, naming the variable and the path",
    (variable) => {
      const options = temporalTlsOptions({ ...MTLS, [variable]: "/tls/missing.pem" }, MTLS_FILES);

      const error = options._unsafeUnwrapErr();
      expect(error).toMatchObject({ kind: "unreadable", variable, path: "/tls/missing.pem" });
      expect(describeTemporalTlsError(error)).toMatch(
        new RegExp(`^${variable} \\(/tls/missing.pem\\) can't be read: .*ENOENT`),
      );
    },
  );

  it.each(["TEMPORAL_TLS_CA_FILE", "TEMPORAL_TLS_CERT_FILE"] as const)(
    "refuses a %s that holds no PEM certificate",
    (variable) => {
      const options = temporalTlsOptions(
        { ...MTLS, [variable]: "/tls/key.pem" },
        files({ "/tls/ca.pem": CERTIFICATE, "/tls/cert.pem": CERTIFICATE, "/tls/key.pem": KEY }),
      );

      expect(options._unsafeUnwrapErr()).toEqual({ kind: "not_a_certificate", variable });
    },
  );

  it("refuses a key file that holds no private key, quoting none of it", () => {
    const garbage = Buffer.from(
      "-----BEGIN PRIVATE KEY-----\nc2VjcmV0LWJ5dGVz\n-----END PRIVATE KEY-----\n",
    );

    const options = temporalTlsOptions(
      MTLS,
      files({ "/tls/ca.pem": CERTIFICATE, "/tls/cert.pem": CERTIFICATE, "/tls/key.pem": garbage }),
    );

    const error = options._unsafeUnwrapErr();
    expect(error).toEqual({ kind: "not_a_private_key" });
    expect(describeTemporalTlsError(error)).not.toContain("c2VjcmV0LWJ5dGVz");
  });
});

describe("the env schema", () => {
  const schema = z.object(temporalTlsEnvFields).superRefine(refineTemporalTlsEnv);

  it("reads unset as plaintext", () => {
    expect(schema.parse({})).toEqual({ TEMPORAL_TLS: false });
  });

  it.each([
    ["true", true],
    ["1", true],
    ["false", false],
    ["0", false],
  ])("reads TEMPORAL_TLS=%s as %s", (value, enabled) => {
    expect(schema.parse({ TEMPORAL_TLS: value }).TEMPORAL_TLS).toBe(enabled);
  });

  it("refuses a TEMPORAL_TLS value it doesn't know rather than reading it as off", () => {
    expect(schema.safeParse({ TEMPORAL_TLS: "yes" }).success).toBe(false);
  });

  it("refuses a certificate without its key, at the missing variable", () => {
    const parsed = schema.safeParse({
      TEMPORAL_TLS: "true",
      TEMPORAL_TLS_CERT_FILE: "/tls/cert.pem",
    });

    const issue = expectDefined(parsed.error?.issues[0], "issue");
    expect(issue.path).toEqual(["TEMPORAL_TLS_KEY_FILE"]);
    expect(issue.message).toMatch(/go together/);
  });

  it("refuses a TLS file with TLS off", () => {
    const parsed = schema.safeParse({ TEMPORAL_TLS_CA_FILE: "/tls/ca.pem" });

    const issue = expectDefined(parsed.error?.issues[0], "issue");
    expect(issue.path).toEqual(["TEMPORAL_TLS"]);
    expect(issue.message).toMatch(/TEMPORAL_TLS_CA_FILE set without TEMPORAL_TLS=true/);
  });
});
