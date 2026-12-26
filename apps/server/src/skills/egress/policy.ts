import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { isWriteRequest, type RequestPath } from "../ast-rules.js";
import {
  type Destination,
  defaultPort,
  destinationAllowed,
  parseHttpUrl,
  portOf,
} from "../http-destination.js";
import type { BoundSecret } from "../secret-binding.js";
import type { EgressSubject } from "./credential.js";
import type { EgressLimitsKey } from "./pin-tunnel.js";
import type { RecordedRefusalReason } from "./reasons.js";
import {
  type EgressBindings,
  placeSecrets,
  type SecretSite,
  usesOf,
  withoutPlaceholders,
} from "./secret-placement.js";

/**
 * What the egress proxy does with one request: a pure function of the request
 * and its credential's admission (design/skills.md → Egress proxy → Per
 * request). The proxy resolves nothing before it answers `forward`.
 */

/** Where a request's credential stands. */
export type EgressAdmission =
  /** No credential, more than one, or one whose MAC fails: there is no subject. */
  | { kind: "missing" }
  /** A valid credential whose subject is not where its class is admitted. */
  | { kind: "revoked"; subject: EgressSubject }
  | {
      kind: "admitted";
      subject: EgressSubject;
      allow: ReadonlyArray<string>;
      /** Which of the tunnel's limits hold for its connections. */
      limits: EgressLimitsKey;
      /** A shadow run's writes are recorded and answered, never sent. */
      shadow: boolean;
      /** The secrets the proxy fills in; only a run has any. */
      bound: ReadonlyArray<BoundSecret>;
    }
  /** Every request to an allowed host is recorded and answered, none sent. */
  | { kind: "shadow_only"; subject: EgressSubject; allow: ReadonlyArray<string> };

export interface EgressRequest {
  method: string;
  /** Absolute, as the wire layer read it. */
  url: string;
  /** Where the wire layer would connect: an absolute URL's destination, else the tunnel's. */
  destination: Destination;
  headers: ReadonlyArray<readonly [name: string, value: string]>;
  /** The body held; empty when it passed the cap and was dropped. */
  body: Uint8Array;
}

/** What the audit records of a request's target: no query, no userinfo. */
export interface EgressTarget {
  method: string;
  origin: string;
  path: string;
}

export type EgressDecision =
  | { kind: "refuse"; reason: "credential_missing" }
  | {
      kind: "refuse";
      reason: RecordedRefusalReason;
      subject: EgressSubject;
      target: EgressTarget;
      /** What the audit says of the bound secrets it named. */
      bindings: EgressBindings;
    }
  | {
      kind: "shadow";
      subject: EgressSubject;
      target: EgressTarget;
      /** What the audit says of the bound secrets it named. */
      bindings: EgressBindings;
    }
  | {
      kind: "forward";
      subject: EgressSubject;
      target: EgressTarget;
      /** The URL that was checked, which is the one to send. */
      url: string;
      limits: EgressLimitsKey;
      /** Where bound secrets' values go before it is sent. */
      sites: ReadonlyArray<SecretSite>;
      /** The bound secrets whose placeholder is anywhere else, which it is sent with. */
      misused: ReadonlyArray<string>;
    };

/** One host, one spelling: lower case, no trailing dot, no IPv6 brackets. */
export function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
}

/**
 * Where a `Host` header or a `CONNECT` target points, its host normalised and a
 * port it leaves out `impliedPort`; null when it is not one.
 */
export function destinationOfAuthority(authority: string, impliedPort: number): Destination | null {
  const parsed = /^(\[[^\]]+\]|[^:[\]/@?#\\\s]+)(?::(\d{1,5}))?$/.exec(authority.trim());
  if (parsed?.[1] === undefined) return null;
  const port = parsed[2] === undefined ? impliedPort : Number(parsed[2]);
  return port < 1 || port > 65_535 ? null : { host: normalizeHost(parsed[1]), port };
}

export function decideEgress(
  request: EgressRequest,
  admission: EgressAdmission,
  requestCapBytes: number,
  placeholderOf: (subject: EgressSubject, secret: string) => string,
): EgressDecision {
  return match(admission)
    .returnType<EgressDecision>()
    .with({ kind: "missing" }, () => ({ kind: "refuse", reason: "credential_missing" }))
    .with({ kind: "revoked" }, ({ subject }) => ({
      kind: "refuse",
      reason: "credential_revoked",
      subject,
      target: egressTarget(request.method, request.url),
      bindings: [],
    }))
    .with({ kind: P.union("admitted", "shadow_only") }, (known) => {
      const url = checkedUrl(request.url);
      const held =
        known.kind === "admitted"
          ? known.bound.map((secret) => ({
              ...secret,
              placeholder: placeholderOf(known.subject, secret.name),
            }))
          : [];
      const { sites, misused } = url
        .map((checked) => placeSecrets({ ...request, url: checked }, held))
        .unwrapOr({ sites: [], misused: [] });
      const bindings = [
        ...usesOf(
          "withheld",
          sites.map(({ name }) => name),
        ),
        ...usesOf("misuse", misused),
      ];
      const target = egressTarget(request.method, request.url);
      const refuse = (reason: RecordedRefusalReason) =>
        ({ kind: "refuse", reason, subject: known.subject, target, bindings }) as const;
      if (url.isErr()) return refuse("not_http");
      if (overCap(request, requestCapBytes)) return refuse("too_large");
      const host = normalizeHost(url.value.hostname);
      // The URL's port is the one connected to, since the URL is what is sent.
      const destination = { host, port: portOf(url.value) };
      if (
        !namesOnly(request, destination, defaultPort(url.value.protocol)) ||
        !destinationAllowed(destination, known.allow, "web")
      ) {
        return refuse("host_not_allowed");
      }
      if (known.kind === "shadow_only") {
        return { kind: "shadow", subject: known.subject, target, bindings };
      }
      const filled = sites.flatMap(({ at }) => (at.kind === "path" ? [at.index] : []));
      // An encoded slash moves the segments a server reads off the ones counted here.
      const path: RequestPath =
        filled.length > 0 && /%2f/i.test(url.value.pathname)
          ? { kind: "templated" }
          : { kind: "literal", path: url.value.pathname, filled };
      if (known.shadow && isWriteRequest(request.method, host, path)) {
        return { kind: "shadow", subject: known.subject, target, bindings };
      }
      return {
        kind: "forward",
        subject: known.subject,
        target,
        url: url.value.href,
        limits: known.limits,
        sites,
        misused,
      };
    })
    .exhaustive();
}

/** `url` with one spelling of its host, and without the parts no server is sent. */
function checkedUrl(url: string): Result<URL, "not_http"> {
  return parseHttpUrl(url)
    .mapErr(() => "not_http" as const)
    .andThen((parsed) => {
      parsed.username = "";
      parsed.password = "";
      parsed.hash = "";
      parsed.hostname = parsed.hostname.replace(/\.$/, "");
      return parsed.hostname === "" ? err("not_http" as const) : ok(parsed);
    });
}

/** What the audit records of a request, whose url may be no absolute one. */
export function egressTarget(method: string, url: string): EgressTarget {
  return checkedUrl(url).match(
    ({ origin, pathname }) => ({ method, origin, path: withoutPlaceholders(pathname) }),
    () => ({ method, origin: "", path: "" }),
  );
}

/**
 * Whether the wire's destination and every `Host` header name `checked`, port
 * included. A server that routes by `Host` would otherwise take the request to
 * a tenant the allowlist never named.
 */
function namesOnly(request: EgressRequest, checked: Destination, impliedPort: number): boolean {
  const hosts = request.headers.filter(([name]) => name.toLowerCase() === "host");
  const isChecked = (named: Destination | null) =>
    named !== null && named.host === checked.host && named.port === checked.port;
  const { host, port } = request.destination;
  return (
    isChecked({ host: normalizeHost(host), port }) &&
    hosts.length <= 1 &&
    hosts.every(([, value]) => isChecked(destinationOfAuthority(value, impliedPort)))
  );
}

/** Whether the body passes the cap, declared or found out by the wire layer dropping it. */
function overCap(request: EgressRequest, capBytes: number): boolean {
  const header = (wanted: string) =>
    request.headers.find(([name]) => name.toLowerCase() === wanted)?.[1];
  const declared = Number(header("content-length") ?? 0);
  const announced = declared !== 0 || header("transfer-encoding") !== undefined;
  return declared > capBytes || (announced && request.body.byteLength === 0);
}
