/**
 * The registry-host rule for a pull's `fromImage` and a distribution
 * lookup's name (design/sandbox.md → Proxy Design → Route table, Images).
 * A registry host that is `localhost`, a `*.localhost` name, one of the
 * standard loopback aliases in `/etc/hosts` or an IP literal is denied: the
 * daemon trusts the host's loopback as an insecure registry by default, and
 * an address literal reaches the LAN. A name that resolves there through
 * DNS is outside this rule (design/sandbox.md → Residuals).
 *
 * The host is derived as distribution/reference's `splitDockerDomain` does:
 * the reference's first `/`-separated component is a registry host when it
 * holds `.` or `:`, is `localhost`, or has an uppercase letter; otherwise
 * the image is on Docker Hub. A tag or digest follows the path, never the
 * host, so a separate `tag` cannot move the pull to another registry.
 *
 * Hostnames compare case-insensitively, after an optional port and any
 * trailing dots are dropped, since a resolver reads `localhost.` as
 * `localhost` even though the reference grammar rejects it.
 */

import { err, ok, type Result } from "neverthrow";
import { denied, type ProxyRejection } from "./rejection.js";

/**
 * The loopback aliases of a stock `/etc/hosts`. Only `localhost.localdomain`
 * of `*.localdomain` is denied: other names under it are site-assigned.
 */
const LOOPBACK_ALIASES: ReadonlySet<string> = new Set([
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
]);

/** One `inet_aton` part: hex (`0x`), octal (leading `0`) or decimal. */
const INET_PART = /^(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)$/;

/** `denied` when `reference` names a local or IP-literal registry host. */
export function checkRegistryHost(reference: string): Result<void, ProxyRejection> {
  const domain = registryDomain(reference);
  if (domain === null || !isLocalOrAddress(domain)) return ok(undefined);
  return err(denied(`The registry host ${domain}`));
}

/** The registry host and port as written, or `null` for a Docker Hub image. */
function registryDomain(reference: string): string | null {
  const slash = reference.indexOf("/");
  if (slash === -1) return null;
  const first = reference.slice(0, slash);
  const isDomain = /[.:]/.test(first) || first === "localhost" || first !== first.toLowerCase();
  return isDomain ? first : null;
}

/**
 * Any bracketed host is an IPv6 literal, with or without a zone or port;
 * a host with more than one `:` is an unbracketed one.
 */
function isLocalOrAddress(domain: string): boolean {
  if (domain.startsWith("[")) return true;
  const colon = domain.indexOf(":");
  if (colon !== -1 && domain.indexOf(":", colon + 1) !== -1) return true;
  const host = (colon === -1 ? domain : domain.slice(0, colon)).toLowerCase().replace(/\.+$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    LOOPBACK_ALIASES.has(host) ||
    isInetAtonAddress(host)
  );
}

/**
 * Whether `inet_aton` accepts `host`: one to four parts, each at most 255
 * but the last, which fills the bytes the others leave (`127.1`,
 * `2130706433`, `0x7f.0.0.1`).
 */
function isInetAtonAddress(host: string): boolean {
  const parts = host.split(".");
  if (parts.length > 4 || !parts.every((part) => INET_PART.test(part))) return false;
  const last = parts.length - 1;
  return parts.every((part, i) => {
    const max = i === last ? (1n << BigInt(8 * (4 - last))) - 1n : 255n;
    return partValue(part) <= max;
  });
}

function partValue(part: string): bigint {
  return part.length > 1 && part.startsWith("0") && !part.startsWith("0x")
    ? BigInt(`0o${part.slice(1)}`)
    : BigInt(part);
}
