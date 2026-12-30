import { err, ok, type Result } from "neverthrow";

/**
 * Where `ctx.http` may send a request: the URL checks the handler makes at
 * run time and the register-time Effects gate makes on a literal URL, one
 * implementation for both (design/skills-deploy.md → Register-time gates).
 */

/** Why a URL is not one `ctx.http` sends. */
export type HttpUrlRefusal = { kind: "unparseable" } | { kind: "not_http"; protocol: string };

/**
 * `url` parsed by WHATWG `URL.parse`, refused unless it is `http:` or
 * `https:`: a schema check that accepts any parseable URL would also admit
 * `file:` and `data:`, turning a network call into a host-filesystem read.
 */
export function parseHttpUrl(url: string): Result<URL, HttpUrlRefusal> {
  const parsed = URL.parse(url);
  if (parsed === null) return err({ kind: "unparseable" });
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return err({ kind: "not_http", protocol: parsed.protocol });
  }
  return ok(parsed);
}

/** Where a request goes. */
export interface Destination {
  host: string;
  port: number;
}

/** The port an `http:` or `https:` authority without one means. */
export function defaultPort(protocol: string): number {
  return protocol === "https:" ? 443 : 80;
}

/** The port `url` connects to. */
export function portOf(url: URL): number {
  return url.port === "" ? defaultPort(url.protocol) : Number(url.port);
}

/**
 * The ports a `network.allow` entry without a port admits, which depends on
 * who carries the request:
 *
 * - `web`: 80 and 443, whichever the scheme. The egress proxy's rule.
 * - `any`: every port. The rule of `ctx.http` performed by the host itself,
 *   and of register, which judges a manifest whether or not a proxy runs.
 */
export type BareEntryPorts = "web" | "any";

const BARE_ENTRY_ADMITS: Readonly<Record<BareEntryPorts, (port: number) => boolean>> = {
  web: (port) => port === 80 || port === 443,
  any: () => true,
};

/** An entry of `network.allow`, which `SkillNetworkHostSchema` has checked: `host` or `host:port`. */
function parseEntry(entry: string): { host: string; port: number | null } {
  const [host = "", port] = entry.toLowerCase().split(":");
  return { host, port: port === undefined ? null : Number(port) };
}

/**
 * Whether an entry's host covers `host`, compared without case. It matches
 * exactly, or — written `*.example.com` — matches any host under that zone at
 * any depth, so `a.b.example.com` is admitted alongside `api.example.com`. The
 * apex is not implied: a skill wanting `example.com` itself lists it.
 *
 * Depth is deliberate rather than incidental — a CDN or bucket host is
 * routinely several labels deep, and a single-label rule would push authors
 * toward listing a bare apex, which is broader. It does mean a wildcard over a
 * zone with third-party sub-labels admits those too; that property belongs to
 * the zone, not the depth, and is a reason to name hosts exactly where the
 * zone is shared.
 */
function covers(entryHost: string, host: string): boolean {
  const name = host.toLowerCase();
  return entryHost.startsWith("*.") ? name.endsWith(entryHost.slice(1)) : name === entryHost;
}

/**
 * Whether a manifest's `network.allow` admits `destination`. An entry with a
 * port admits that port alone, and one without the ports `bare` names. An
 * empty list matches nothing, which is what makes "no `network:` block" mean
 * "no network" rather than "no restriction".
 */
export function destinationAllowed(
  { host, port }: Destination,
  allow: ReadonlyArray<string>,
  bare: BareEntryPorts,
): boolean {
  return allow.map(parseEntry).some((entry) => {
    if (!covers(entry.host, host)) return false;
    return entry.port === null ? BARE_ENTRY_ADMITS[bare](port) : entry.port === port;
  });
}

/** Whether `network.allow` admits `host` on any port. */
export function hostListed(host: string, allow: ReadonlyArray<string>): boolean {
  return allow.some((entry) => covers(parseEntry(entry).host, host));
}

/** Why `network.allow` does not admit `destination`, and for a port what would. */
export function describeNotAllowed(
  { host, port }: Destination,
  allow: ReadonlyArray<string>,
): string {
  return hostListed(host, allow)
    ? `port ${port} of '${host}' is not in this skill's network.allow list; an entry '${host}:${port}' allows it`
    : `'${host}' is not in this skill's network.allow list`;
}
