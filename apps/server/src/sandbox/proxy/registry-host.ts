/**
 * The registry-host rule for a pull's `fromImage` and a distribution
 * lookup's name (design/sandbox.md → Proxy Design → Route table, Images).
 * A registry host that is `localhost`, a `*.localhost` name, a stock
 * loopback alias or an IP literal is denied: the daemon trusts the host's
 * loopback as an insecure registry by default, and an address literal
 * reaches the LAN. A host over 255 characters, port aside, or a host and
 * port over 261 (a `:` and five digits more), is denied before it is
 * classified and without being named.
 * A name that resolves to loopback or the LAN through DNS is outside this
 * rule (design/sandbox.md → Residuals).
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
 * The loopback aliases of a stock Debian or Fedora `/etc/hosts`. Of
 * `*.localdomain`, only `localhost.localdomain` and the names under it,
 * which nss-myhostname resolves to loopback, are denied: other names under
 * it are site-assigned.
 */
const LOOPBACK_ALIASES: ReadonlySet<string> = new Set([
  "localhost.localdomain",
  "localhost4",
  "localhost4.localdomain4",
  "localhost6",
  "localhost6.localdomain6",
  "ip6-localhost",
  "ip6-loopback",
]);

const MAX_HOST_LENGTH = 255;

/** A host of `MAX_HOST_LENGTH` with a `:` and a five-digit port. */
const MAX_DOMAIN_LENGTH = MAX_HOST_LENGTH + 6;

/** One `inet_aton` part: hex (`0x`), octal (leading `0`) or decimal. */
const INET_PART = /^(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)$/;

/** `denied` when `reference` names a local or IP-literal registry host. */
export function checkRegistryHost(reference: string): Result<void, ProxyRejection> {
  const domain = registryDomain(reference);
  if (domain === null) return ok(undefined);
  const colon = domain.indexOf(":");
  const host = colon === -1 ? domain : domain.slice(0, colon);
  if (host.length > MAX_HOST_LENGTH || domain.length > MAX_DOMAIN_LENGTH) {
    return err(
      denied(
        `A registry host over ${MAX_HOST_LENGTH} characters, or ${MAX_DOMAIN_LENGTH} with its port,`,
      ),
    );
  }
  return isLocalOrAddress(domain, host)
    ? err(denied(`The registry host ${domain}`))
    : ok(undefined);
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
 * `host` is `domain` up to its first `:`. Any bracketed host is an IPv6
 * literal, with or without a zone or port; a domain with more than one `:`
 * is an unbracketed one.
 */
function isLocalOrAddress(domain: string, host: string): boolean {
  if (domain.startsWith("[")) return true;
  if (domain.indexOf(":", host.length + 1) !== -1) return true;
  const name = withoutTrailingDots(host.toLowerCase());
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name.endsWith(".localhost.localdomain") ||
    LOOPBACK_ALIASES.has(name) ||
    isInetAtonAddress(name)
  );
}

/** `host` without its trailing dots, found by an index walk that is linear in their number. */
function withoutTrailingDots(host: string): string {
  let end = host.length;
  while (end > 0 && host[end - 1] === ".") end -= 1;
  return host.slice(0, end);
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
