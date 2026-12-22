import { request as httpRequest, type IncomingMessage } from "node:http";
import { pipeline, Readable, type Transform } from "node:stream";
import { constants, createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { readCapped } from "../../util/read-capped.js";
import { runUntraced } from "../../util/untraced.js";
import type { CtxErrorKind } from "../ctx-contract.js";
import {
  type CtxHttp,
  type CtxHttpAnswer,
  type CtxHttpRefusal,
  type CtxHttpRequest,
  MAX_HTTP_RESPONSE_BYTES,
  responseTooLarge,
} from "../ctx-http.js";
import { proxyAuthorization } from "./credential.js";
import {
  EGRESS_REASON_HEADER,
  EGRESS_REFUSAL_STATUS,
  type EgressRefusalReason,
  isRecordedRefusal,
} from "./reasons.js";

/**
 * `ctx.http` as the egress proxy's client (design/skills.md → Egress proxy →
 * One path): a plain absolute-URL request on its Unix socket with the
 * run's credential. The proxy decides, sends and records; there is no other way out.
 */

export interface ProxiedCtxHttpOptions {
  socketPath: string;
  credential: string;
  /** The run ended: its requests in flight end with it. */
  signal: AbortSignal;
}

export function proxiedCtxHttp(options: ProxiedCtxHttpOptions): CtxHttp {
  return { send: (request) => sendProxied(options, request) };
}

/** What each refusal of the proxy's raises in the skill. */
const REFUSALS: Readonly<Record<EgressRefusalReason, { kind: CtxErrorKind; why: string }>> = {
  host_not_allowed: {
    kind: "blocked_destination",
    why:
      "this skill's network.allow list does not admit this host on this port. " +
      "An entry `host` admits ports 80 and 443, and `host:port` that port alone",
  },
  blocked_address: {
    kind: "blocked_destination",
    why: "the host resolves to an address on the host's own network",
  },
  not_http: { kind: "blocked_destination", why: "the destination is not an http or https one" },
  too_large: { kind: "request_too_large", why: "the request body is over the proxy's limit" },
  credential_missing: { kind: "network_error", why: "the egress proxy does not know this run" },
  credential_revoked: { kind: "network_error", why: "the run is no longer in flight" },
  over_limit: { kind: "network_error", why: "the run has too many requests open" },
  upstream_error: { kind: "network_error", why: "the host could not be reached" },
  unavailable: { kind: "network_error", why: "the egress proxy could not check or record it" },
};

/** The connection's own headers, which this client and the proxy set between them. */
const CONNECTION_HEADERS = [
  "connection",
  "content-length",
  "expect",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;

const DEFAULT_HEADERS = {
  accept: "*/*",
  "accept-encoding": "gzip, br",
  "user-agent": "cogmo-skill",
} as const;

async function sendProxied(
  { socketPath, credential, signal }: ProxiedCtxHttpOptions,
  request: CtxHttpRequest,
): Promise<CtxHttpAnswer> {
  // Not the path: it may hold a secret the run was given.
  const target = request.url.origin;
  const headers = requestHeaders(request);
  if (headers.isErr()) return { result: err(headers.error), target, recorded: false };
  const timeout = AbortSignal.timeout(request.timeoutMs);
  const url = new URL(request.url);
  url.hash = "";
  const outgoing = runUntraced(() =>
    httpRequest({
      socketPath,
      method: request.method,
      path: url.href,
      headers: {
        host: url.host,
        ...headers.value,
        "proxy-authorization": proxyAuthorization(credential),
        connection: "close",
      },
      agent: false,
      signal: AbortSignal.any([signal, timeout]),
    }),
  );
  let connected = false;
  // Until the proxy answers, nothing says it wrote a row: two rows for one
  // call rather than none.
  let recorded = false;
  outgoing.once("socket", (socket) => socket.once("connect", () => (connected = true)));
  try {
    const response = await answered(outgoing, request.body);
    const reason = refusalOf(response);
    if (reason !== null) {
      const { kind, why } = REFUSALS[reason];
      const message = `http.request to ${target} refused: ${why}`;
      return { result: err({ kind, message }), target, recorded: isRecordedRefusal(reason) };
    }
    recorded = true;
    return { result: await read(response), target, recorded };
  } catch {
    // The error's own text is dropped: it names the proxy, not the upstream.
    const refusal: CtxHttpRefusal = timeout.aborted
      ? { kind: "timeout", message: `http.request to ${target} timed out` }
      : {
          kind: "network_error",
          message: connected
            ? `http.request to ${target} failed: the connection ended before a whole response`
            : `http.request to ${target} failed: the egress proxy is not answering`,
        };
    return { result: err(refusal), target, recorded };
  } finally {
    outgoing.destroy();
  }
}

/** The request's headers with the defaults a body and a client bring, or why they cannot be sent. */
function requestHeaders(request: CtxHttpRequest): Result<Record<string, string>, CtxHttpRefusal> {
  try {
    // `fetch`'s own checks of a method, its body and its headers.
    const { headers } = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      ...(request.body !== null && { body: request.body }),
    });
    for (const name of CONNECTION_HEADERS) headers.delete(name);
    return ok({ ...DEFAULT_HEADERS, ...Object.fromEntries(headers) });
  } catch {
    // The error's text can quote a header's value or the url's credentials.
    return err({
      kind: "invalid_args",
      message:
        "http.request cannot send this request: a header is malformed, the url holds " +
        "credentials, or a GET or HEAD has a body",
    });
  }
}

function answered(
  outgoing: ReturnType<typeof httpRequest>,
  body: string | null,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    outgoing.once("response", resolve);
    // Kept for the request's whole life: an error after its response is the response's too.
    outgoing.on("error", reject);
    if (body === null) outgoing.end();
    else outgoing.end(body);
  });
}

async function read(response: IncomingMessage): Promise<CtxHttpAnswer["result"]> {
  const received = await readCapped(
    // Node types `toWeb` as its own ReadableStream, which the DOM's Response does not take.
    new Response(Readable.toWeb(decoded(response)) as ReadableStream<Uint8Array>),
    MAX_HTTP_RESPONSE_BYTES,
  );
  return match(received)
    .returnType<CtxHttpAnswer["result"]>()
    .with({ kind: "truncated" }, () => err(responseTooLarge()))
    .with({ kind: "whole" }, ({ text }) =>
      ok({ status: response.statusCode ?? 0, headers: responseHeaders(response), body: text }),
    )
    .exhaustive();
}

/** The proxy's own refusal, or null for an upstream's response. */
function refusalOf({ headers }: IncomingMessage): EgressRefusalReason | null {
  const reason = headers[EGRESS_REASON_HEADER];
  return typeof reason === "string" && isRefusal(reason) ? reason : null;
}

function isRefusal(reason: string): reason is EgressRefusalReason {
  return Object.hasOwn(EGRESS_REFUSAL_STATUS, reason);
}

/** As `fetch` shows them: a repeated header's values joined. */
function responseHeaders({ rawHeaders }: IncomingMessage): Record<string, string> {
  const headers = new Headers();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    headers.append(rawHeaders[i] ?? "", rawHeaders[i + 1] ?? "");
  }
  return Object.fromEntries(headers);
}

/** Ends a coding's stream at the bytes there are; a cut connection is an error before that. */
const LENIENT_ZLIB = { flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH };
const LENIENT_BROTLI = {
  flush: constants.BROTLI_OPERATION_FLUSH,
  finishFlush: constants.BROTLI_OPERATION_FLUSH,
};

/** Past this many, a response's codings are left on: each one is a decoder to hold. */
const MAX_CODINGS = 5;

/** The body without its content codings, left as it is when one is unknown. */
function decoded(response: IncomingMessage): Readable {
  const codings = (response.headers["content-encoding"] ?? "")
    .split(",")
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding !== "" && coding !== "identity")
    .reverse();
  const decoders = codings.map(decoderOf).filter((decoder) => decoder !== null);
  if (decoders.length !== codings.length || codings.length > MAX_CODINGS) return response;
  return decoders.reduce<Readable>(
    // The last stream carries an error of any before it, to the one who reads it.
    (source, decoder) => pipeline(source, decoder(), () => undefined),
    response,
  );
}

function decoderOf(coding: string): (() => Transform) | null {
  return match(coding)
    .with("gzip", "x-gzip", () => () => createGunzip(LENIENT_ZLIB))
    .with("deflate", () => () => createInflate(LENIENT_ZLIB))
    .with("br", () => () => createBrotliDecompress(LENIENT_BROTLI))
    .otherwise(() => null);
}
