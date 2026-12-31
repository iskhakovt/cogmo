import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { isBlockedAddress, type ResolveHost } from "../util/blocked-address.js";
import { describeError } from "../util/describe-error.js";
import { type CappedBody, readCapped } from "../util/read-capped.js";
import type { CtxErrorKind, CtxResultOf } from "./ctx-contract.js";
import { describeNotAllowed, destinationAllowed, portOf } from "./http-destination.js";

/**
 * How `ctx.http` reaches the network: straight from the host, or as the
 * egress proxy's client (`egress/proxied-ctx-http.ts`).
 */

/** A request the handler has validated. */
export interface CtxHttpRequest {
  method: string;
  /** Absolute, `http:` or `https:`. */
  url: URL;
  headers: Readonly<Record<string, string>>;
  body: string | null;
  timeoutMs: number;
}

export interface CtxHttpRefusal {
  kind: CtxErrorKind;
  message: string;
  /** What the audit row records in place of `kind`. */
  auditAs?: string;
}

export interface CtxHttpAnswer {
  /** A 4xx/5xx is a response; only a failure to obtain one refuses. */
  result: Result<CtxResultOf<"http.request">, CtxHttpRefusal>;
  /** The destination's origin, as an audit row names it: a path or a query can carry a credential. */
  target: string;
  /** Whether the egress proxy recorded the call, which then needs no row from the handler. */
  recorded: boolean;
}

export interface CtxHttp {
  send(request: CtxHttpRequest): Promise<CtxHttpAnswer>;
}

/**
 * Cap on a response's decoded body. It is decoded into the WASM heap, so an
 * unbounded read is an OOM the skill cannot catch; the cap is enforced while
 * streaming, so an oversized body is abandoned mid-flight.
 */
export const MAX_HTTP_RESPONSE_BYTES = 5 * 1024 * 1024;

/**
 * Refused rather than truncated past the cap: a cut JSON or CSV body would
 * parse as something else.
 */
export function responseTooLarge(): CtxHttpRefusal {
  return {
    kind: "response_too_large",
    message: `http.request response exceeded ${MAX_HTTP_RESPONSE_BYTES} bytes`,
  };
}

export interface DirectCtxHttpOptions {
  /** The manifest's `network.allow`. */
  allow: ReadonlyArray<string>;
  /** Injected so tests can pin an address without a real DNS round-trip. */
  resolveHost?: ResolveHost;
  /**
   * Sends the request once the destination has passed the allowlist and
   * address checks. Defaults to the global `fetch`, looked up per call.
   */
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

/** `ctx.http` performed by the host itself, for a deployment without the egress proxy. */
export function directCtxHttp(opts: DirectCtxHttpOptions): CtxHttp {
  const resolveHost = opts.resolveHost ?? ((hostname) => lookup(hostname, { all: true }));
  const fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
  return {
    send: async (request) => ({
      result: await sendDirect({ allow: opts.allow, resolveHost, fetch: fetchImpl }, request),
      target: request.url.origin,
      recorded: false,
    }),
  };
}

/**
 * Bound a promise that has no abort signal of its own. `dns.lookup` takes
 * no `AbortSignal`, so without this a resolver that never answers holds
 * the call open regardless of what the caller asked for. The underlying
 * work is not cancelled — nothing here can cancel it — but the skill
 * stops waiting on it.
 */
async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const e = new Error(`timed out after ${ms}ms ${what}`);
          e.name = "TimeoutError";
          reject(e);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A thrown fetch or resolver error, as the kind the skill sees. */
function transportKind(e: unknown): "timeout" | "network_error" {
  return e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network_error";
}

async function sendDirect(
  deps: Required<DirectCtxHttpOptions>,
  request: CtxHttpRequest,
): Promise<CtxHttpAnswer["result"]> {
  const { method, url, headers, body, timeoutMs } = request;
  // Every message names the origin alone: a run records the error it ends with.
  const target = url.origin;
  // `fetch` refuses these with an error that quotes the whole url.
  if (url.username !== "" || url.password !== "") {
    return err({
      kind: "invalid_args",
      message: `http.request refused ${target}: the url holds credentials; send them in a header`,
    });
  }
  // Ahead of resolution: a host the manifest never declared should not even
  // produce a DNS query, and this is the check that bounds where a secret
  // the skill is holding can travel. The address guard below answers a
  // different question — whether a permitted name points somewhere internal.
  const destination = { host: url.hostname, port: portOf(url) };
  if (!destinationAllowed(destination, deps.allow, "any")) {
    return err({
      kind: "blocked_destination",
      message:
        deps.allow.length === 0
          ? `http.request refused ${target}: this skill declares no 'network:' block, so it has no network access`
          : `http.request refused ${target}: ${describeNotAllowed(destination, deps.allow)}`,
      auditAs: "not_in_allowlist",
    });
  }
  // One budget spans resolution and the request. Starting the clock at
  // the fetch would let a slow resolver add unbounded time in front of
  // it, so a caller asking for 5s could wait far longer.
  const budgetStartedMs = Date.now();

  // An IPv6 literal reaches `URL.hostname` wrapped in brackets, which no
  // allowlist entry can match, so anything arriving here is a name or an
  // IPv4 literal — either of which the resolver takes as written.
  const hostname = url.hostname;
  let resolved: ReadonlyArray<LookupAddress>;
  try {
    resolved = await withDeadline(deps.resolveHost(hostname), timeoutMs, `resolving ${hostname}`);
  } catch (e) {
    // A resolver deadline is a timeout like any other — classifying it
    // as a transport failure would tell a caller not to retry something
    // that is worth retrying.
    return err({
      kind: transportKind(e),
      message: `http.request could not resolve ${target}: ${describeError(e)}`,
    });
  }
  // Judged on resolved addresses because the targets worth reaching are
  // names (`hindsight`, `localhost`), not dotted quads. Why, and the
  // DNS-rebinding residual: design/skills.md → Host context (`ctx`).
  const blocked = resolved.find((r) => isBlockedAddress(r.address, r.family));
  if (blocked) {
    return err({
      kind: "blocked_destination",
      message:
        `http.request refused ${target}: ${hostname} resolves to ${blocked.address}, ` +
        `which is on the host's own network rather than the public internet`,
    });
  }

  let response: Response;
  try {
    response = await deps.fetch(url.href, {
      method,
      headers,
      ...(body !== null && { body }),
      // Not followed: a redirect is a second destination, and following
      // it here would skip the resolve check above — the standard way
      // around an SSRF guard. The 3xx and its `location` come back to
      // the skill, which reaches the next hop with another call that
      // gets checked like any other.
      redirect: "manual",
      // What survived resolution. Reusing the whole budget here would
      // let a call asking for 10s run for nearly 20.
      signal: AbortSignal.timeout(Math.max(1, timeoutMs - (Date.now() - budgetStartedMs))),
    });
  } catch (e) {
    return err({
      kind: transportKind(e),
      message: `http.request to ${target} failed: ${describeError(e)}`,
    });
  }

  let received: CappedBody;
  try {
    received = await readCapped(response, MAX_HTTP_RESPONSE_BYTES);
  } catch (e) {
    // The same signal covers the body, so a stall here aborts too —
    // and reads as a timeout rather than a generic transport failure.
    return err({
      kind: transportKind(e),
      message: `http.request to ${target} failed mid-body: ${describeError(e)}`,
    });
  }
  return match(received)
    .returnType<CtxHttpAnswer["result"]>()
    .with({ kind: "truncated" }, () => err(responseTooLarge()))
    .with({ kind: "whole" }, ({ text }) =>
      ok({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: text,
      }),
    )
    .exhaustive();
}
