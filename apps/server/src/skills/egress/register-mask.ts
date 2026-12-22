import { redactEgressCredentials, redactEgressCredentialsIn } from "./credential.js";

/**
 * What masks the credential of `proxyEnv` in the output of an exec that was
 * given it, before register's rejections or a deploy quote it. Without one,
 * the output is left as it is.
 */
export function registerMask(proxyEnv: Readonly<Record<string, string>> | undefined): {
  text(text: string): string;
  json(value: unknown): unknown;
} {
  return proxyEnv === undefined
    ? { text: (text) => text, json: (value) => value }
    : { text: redactEgressCredentials, json: redactEgressCredentialsIn };
}
