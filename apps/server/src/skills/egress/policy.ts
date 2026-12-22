import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { isWriteRequest } from "../ast-rules.js";
import { hostAllowed, parseHttpUrl } from "../http-destination.js";
import type { EgressSubject } from "./credential.js";
import type { EgressRefusalReason } from "./reasons.js";

/**
 * What the egress proxy does with one request: a pure function of the request
 * and its credential's admission (design/skills.md → Egress proxy → Per
 * request). The proxy resolves nothing before it answers `forward`.
 */

/** Where a request's credential stands. */
export type EgressAdmission =
  /** No credential, more than one, or one whose MAC fails: there is no subject. */
  | { kind: "missing" }
  /** A valid credential whose subject is not in flight. */
  | { kind: "revoked"; subject: EgressSubject }
  | {
      kind: "admitted";
      subject: EgressSubject;
      allow: ReadonlyArray<string>;
      /** A shadow run's writes are recorded and answered, never sent. */
      shadow: boolean;
    };

export interface EgressRequest {
  method: string;
  /** Absolute, as the wire layer read it. */
  url: string;
  /** The host the wire layer would connect to: a tunnel's, else the URL's. */
  destinationHost: string;
  headers: ReadonlyArray<readonly [name: string, value: string]>;
  /** Body bytes held; zero when the body passed the cap and was dropped. */
  heldBodyBytes: number;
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
      reason: Exclude<EgressRefusalReason, "credential_missing">;
      subject: EgressSubject;
      target: EgressTarget;
    }
  | { kind: "shadow"; subject: EgressSubject; target: EgressTarget }
  | {
      kind: "forward";
      subject: EgressSubject;
      target: EgressTarget;
      /** The URL that was checked, which is the one to send. */
      url: string;
    };

/** One host, one spelling: lower case, no trailing dot, no IPv6 brackets. */
export function normalizeHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
}

/** The host of a `Host` header or a `CONNECT` target, normalised; null when it is not one. */
export function hostOfAuthority(authority: string): string | null {
  const parsed = /^(\[[^\]]+\]|[^:[\]/@?#\\\s]+)(?::\d{1,5})?$/.exec(authority.trim())?.[1];
  return parsed === undefined ? null : normalizeHost(parsed);
}

export function decideEgress(
  request: EgressRequest,
  admission: EgressAdmission,
  requestCapBytes: number,
): EgressDecision {
  return match(admission)
    .returnType<EgressDecision>()
    .with({ kind: "missing" }, () => ({ kind: "refuse", reason: "credential_missing" }))
    .with({ kind: "revoked" }, ({ subject }) => ({
      kind: "refuse",
      reason: "credential_revoked",
      subject,
      target: egressTarget(request.method, request.url),
    }))
    .with({ kind: "admitted" }, (known) => {
      const url = checkedUrl(request.url);
      const target = egressTarget(request.method, request.url);
      const refuse = (reason: Exclude<EgressRefusalReason, "credential_missing">) =>
        ({ kind: "refuse", reason, subject: known.subject, target }) as const;
      if (url.isErr()) return refuse("not_http");
      if (overCap(request, requestCapBytes)) return refuse("too_large");
      const host = normalizeHost(url.value.hostname);
      if (!namesOnly(request, host) || !hostAllowed(host, known.allow)) {
        return refuse("host_not_allowed");
      }
      const path = { kind: "literal", path: url.value.pathname } as const;
      if (known.shadow && isWriteRequest(request.method, host, path)) {
        return { kind: "shadow", subject: known.subject, target };
      }
      return { kind: "forward", subject: known.subject, target, url: url.value.href };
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
    ({ origin, pathname }) => ({ method, origin, path: pathname }),
    () => ({ method, origin: "", path: "" }),
  );
}

/**
 * Whether the destination and every `Host` header name `host`. A server that
 * routes by `Host` would otherwise take the request to a tenant the allowlist
 * never named.
 */
function namesOnly(request: EgressRequest, host: string): boolean {
  const hosts = request.headers.filter(([name]) => name.toLowerCase() === "host");
  return (
    normalizeHost(request.destinationHost) === host &&
    hosts.length <= 1 &&
    hosts.every(([, value]) => hostOfAuthority(value) === host)
  );
}

/** Whether the body passes the cap, declared or found out by the wire layer dropping it. */
function overCap(request: EgressRequest, capBytes: number): boolean {
  const header = (wanted: string) =>
    request.headers.find(([name]) => name.toLowerCase() === wanted)?.[1];
  const declared = Number(header("content-length") ?? 0);
  const announced = declared !== 0 || header("transfer-encoding") !== undefined;
  return declared > capBytes || (announced && request.heldBodyBytes === 0);
}
