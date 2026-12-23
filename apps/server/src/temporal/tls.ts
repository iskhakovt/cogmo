/**
 * TLS on the connection to the Temporal frontend: the env that configures
 * it, and the one function that turns that env into the SDK's options. The
 * connection it configures backs the client and the worker alike.
 */

import { createPrivateKey } from "node:crypto";
import type { TLSConfig } from "@temporalio/worker";
import { err, ok, Result } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import { describeError } from "../util/describe-error.js";

/** The env variables, each validated alone; `refineTemporalTlsEnv` checks them together. */
export const temporalTlsEnvFields = {
  /** `true` / `1` connects over TLS; unset, `false` or `0` connects in plaintext. */
  TEMPORAL_TLS: z
    .enum(["true", "1", "false", "0"])
    .optional()
    .transform((v) => v === "true" || v === "1"),
  /** PEM CA certificates to trust for the server's certificate. Unset, the system's roots. */
  TEMPORAL_TLS_CA_FILE: z.string().optional(),
  /** PEM client certificate for mutual TLS, with `TEMPORAL_TLS_KEY_FILE`. */
  TEMPORAL_TLS_CERT_FILE: z.string().optional(),
  /** PEM private key of the client certificate. */
  TEMPORAL_TLS_KEY_FILE: z.string().optional(),
  /** The name to verify the server's certificate against and send as SNI. Unset, the address's host. */
  TEMPORAL_TLS_SERVER_NAME: z.string().optional(),
};

export interface TemporalTlsEnv {
  TEMPORAL_TLS: boolean;
  TEMPORAL_TLS_CA_FILE?: string | undefined;
  TEMPORAL_TLS_CERT_FILE?: string | undefined;
  TEMPORAL_TLS_KEY_FILE?: string | undefined;
  TEMPORAL_TLS_SERVER_NAME?: string | undefined;
}

const DEPENDENT_VARIABLES = [
  "TEMPORAL_TLS_CA_FILE",
  "TEMPORAL_TLS_CERT_FILE",
  "TEMPORAL_TLS_KEY_FILE",
  "TEMPORAL_TLS_SERVER_NAME",
] as const;

type FileVariable = "TEMPORAL_TLS_CA_FILE" | "TEMPORAL_TLS_CERT_FILE" | "TEMPORAL_TLS_KEY_FILE";

/** What the env schema refuses, before any file is read. */
type TemporalTlsConfigError =
  /** A TLS setting with TLS off, which would leave the connection plaintext. */
  | { kind: "tls_off"; set: ReadonlyArray<string> }
  /** A client certificate without its key, or a key without its certificate. */
  | { kind: "half_pair"; missing: "TEMPORAL_TLS_CERT_FILE" | "TEMPORAL_TLS_KEY_FILE" };

export type TemporalTlsError =
  | TemporalTlsConfigError
  | { kind: "unreadable"; variable: FileVariable; path: string; reason: string }
  | { kind: "not_a_certificate"; variable: "TEMPORAL_TLS_CA_FILE" | "TEMPORAL_TLS_CERT_FILE" }
  | { kind: "not_a_private_key" };

function configError(env: TemporalTlsEnv): TemporalTlsConfigError | null {
  const set = DEPENDENT_VARIABLES.filter((name) => env[name] !== undefined);
  if (!env.TEMPORAL_TLS && set.length > 0) return { kind: "tls_off", set };
  const hasCert = env.TEMPORAL_TLS_CERT_FILE !== undefined;
  const hasKey = env.TEMPORAL_TLS_KEY_FILE !== undefined;
  if (hasCert && !hasKey) return { kind: "half_pair", missing: "TEMPORAL_TLS_KEY_FILE" };
  if (hasKey && !hasCert) return { kind: "half_pair", missing: "TEMPORAL_TLS_CERT_FILE" };
  return null;
}

/** The env schema's check across the variables: what `temporalTlsOptions` refuses before reading. */
export function refineTemporalTlsEnv(env: TemporalTlsEnv, ctx: z.RefinementCtx): void {
  const error = configError(env);
  if (error === null) return;
  const path = match(error)
    .with({ kind: "tls_off" }, () => "TEMPORAL_TLS")
    .with({ kind: "half_pair" }, ({ missing }) => missing)
    .exhaustive();
  ctx.addIssue({ code: "custom", path: [path], message: describeTemporalTlsError(error) });
}

export function describeTemporalTlsError(error: TemporalTlsError): string {
  return match(error)
    .with(
      { kind: "tls_off" },
      ({ set }) =>
        `${set.join(", ")} set without TEMPORAL_TLS=true: the connection to Temporal would be ` +
        "plaintext. Set TEMPORAL_TLS=true, or unset them.",
    )
    .with(
      { kind: "half_pair" },
      ({ missing }) =>
        `${missing} is unset: TEMPORAL_TLS_CERT_FILE and TEMPORAL_TLS_KEY_FILE go together, ` +
        "for mutual TLS, or both stay unset.",
    )
    .with(
      { kind: "unreadable" },
      ({ variable, path, reason }) => `${variable} (${path}) can't be read: ${reason}.`,
    )
    .with(
      { kind: "not_a_certificate" },
      ({ variable }) => `${variable} holds no PEM certificate (-----BEGIN CERTIFICATE-----).`,
    )
    .with(
      { kind: "not_a_private_key" },
      () => "TEMPORAL_TLS_KEY_FILE holds no unencrypted PEM private key.",
    )
    .exhaustive();
}

/** Reads a file's bytes; throws when it can't. */
export type ReadFile = (path: string) => Uint8Array;

function readVariable(
  read: ReadFile,
  variable: FileVariable,
  path: string,
): Result<Uint8Array, TemporalTlsError> {
  try {
    return ok(read(path));
  } catch (error) {
    return err({ kind: "unreadable", variable, path, reason: describeError(error) });
  }
}

function readCertificate(
  read: ReadFile,
  variable: "TEMPORAL_TLS_CA_FILE" | "TEMPORAL_TLS_CERT_FILE",
  path: string,
): Result<Uint8Array, TemporalTlsError> {
  return readVariable(read, variable, path).andThen(
    (bytes): Result<Uint8Array, TemporalTlsError> =>
      Buffer.from(bytes).includes("-----BEGIN CERTIFICATE-----")
        ? ok(bytes)
        : err({ kind: "not_a_certificate", variable }),
  );
}

function readPrivateKey(read: ReadFile, path: string): Result<Uint8Array, TemporalTlsError> {
  return readVariable(read, "TEMPORAL_TLS_KEY_FILE", path).andThen(
    (bytes): Result<Uint8Array, TemporalTlsError> => {
      try {
        // Parsed only to refuse a wrong file at boot; the error names no part of it.
        createPrivateKey({ key: Buffer.from(bytes), format: "pem" });
        return ok(bytes);
      } catch {
        return err({ kind: "not_a_private_key" });
      }
    },
  );
}

/**
 * The SDK's TLS options for the env: `null` for plaintext, otherwise the
 * certificates and key read from their files. Every connection to Temporal
 * goes through this.
 */
export function temporalTlsOptions(
  env: TemporalTlsEnv,
  read: ReadFile,
): Result<TLSConfig | null, TemporalTlsError> {
  const error = configError(env);
  if (error !== null) return err(error);
  if (!env.TEMPORAL_TLS) return ok(null);
  const { TEMPORAL_TLS_CA_FILE: caFile, TEMPORAL_TLS_SERVER_NAME: serverName } = env;
  const { TEMPORAL_TLS_CERT_FILE: certFile, TEMPORAL_TLS_KEY_FILE: keyFile } = env;
  const ca: Result<Uint8Array | null, TemporalTlsError> =
    caFile === undefined ? ok(null) : readCertificate(read, "TEMPORAL_TLS_CA_FILE", caFile);
  const pair: Result<{ crt: Uint8Array; key: Uint8Array } | null, TemporalTlsError> =
    certFile === undefined || keyFile === undefined
      ? ok(null)
      : readCertificate(read, "TEMPORAL_TLS_CERT_FILE", certFile).andThen((crt) =>
          readPrivateKey(read, keyFile).map((key) => ({ crt, key })),
        );
  return Result.combine([ca, pair]).map(([caBytes, clientCertPair]) => ({
    ...(caBytes !== null && { serverRootCACertificate: caBytes }),
    ...(clientCertPair !== null && { clientCertPair }),
    ...(serverName !== undefined && { serverNameOverride: serverName }),
  }));
}
