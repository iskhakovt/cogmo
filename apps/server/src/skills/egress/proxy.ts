import type { CompletedRequest } from "mockttp";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import type { EgressAudit, EgressCompletion } from "./audit.js";
import { credentialOfTags, type EgressSubject, verifyEgressCredential } from "./credential.js";
import { currentExchange, type EgressExchange } from "./exchange.js";
import { type Gate, type GateLimits, openGate } from "./gate.js";
import {
  type PinTunnel,
  type PinTunnelOptions,
  startPinTunnel,
  type TunnelEnd,
  type TunnelTicket,
} from "./pin-tunnel.js";
import { decideEgress, type EgressAdmission } from "./policy.js";
import { type EgressRefusalReason, refusalReply, shadowReply } from "./reasons.js";
import { secretPlaceholder, substitute, usesOf } from "./secret-placement.js";

/**
 * The egress proxy: mockttp as the wire, behind the gate and in front of the
 * pin tunnel (design/skills-egress.md → Egress proxy).
 */

const log = logger.child({ component: "skills.egress" });

/** The largest request body forwarded. */
export const EGRESS_REQUEST_CAP_BYTES = 5 * 1024 * 1024;

export interface EgressCa {
  /** PEM. */
  key: string;
  cert: string;
}

export interface EgressProxyOptions {
  /** The Unix socket it listens on. */
  socketPath: string;
  ca: EgressCa;
  credentialKey: Uint8Array;
  audit: EgressAudit;
  admit(subject: EgressSubject): Promise<EgressAdmission>;
  /**
   * The values of a run's bound secrets among `names`, one that has none left
   * out; null for a run no longer admitted.
   */
  secrets(
    subject: EgressSubject,
    names: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, string> | null>;
  gate: GateLimits;
  tunnel: PinTunnelOptions;
  /** Roots trusted upstream beside Node's; a test's own CA. */
  upstreamCas?: ReadonlyArray<string>;
}

/** Why a proxy is no more. */
export type EgressProxyEnd =
  | { kind: "closed" }
  /** Its process ended by itself. */
  | { kind: "exited"; code: number | null; signal: NodeJS.Signals | null };

export interface EgressProxy {
  readonly socketPath: string;
  /** Resolves once, when the proxy has ended. */
  readonly ended: Promise<EgressProxyEnd>;
  close(): Promise<void>;
}

/** A forwarded request, until its response or abort completes its row. */
interface InFlight {
  rowId: string;
  ticket: TunnelTicket;
}

export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  // Loaded on use: a deployment without the proxy never pays for it.
  const { getLocal } = await import("mockttp");
  const tunnel = await startPinTunnel(options.tunnel);
  const server = getLocal({
    https: { key: options.ca.key, cert: options.ca.cert },
    http2: false,
    recordTraffic: false,
    suggestChanges: false,
    maxBodySize: EGRESS_REQUEST_CAP_BYTES,
  });
  const inFlight = new Map<string, InFlight>();
  let gate: Gate | null = null;
  let closing = false;
  const ended = Promise.withResolvers<EgressProxyEnd>();

  const complete = async (rowId: string, completion: EgressCompletion) => {
    try {
      await options.audit.complete(rowId, completion);
    } catch (e) {
      log.error({ err: loggableError(e) }, "completing an egress audit row failed");
    }
  };

  /** Completes a request's row, once, from the tunnel's record of its connection. */
  const settle = (id: string, completion: (end: TunnelEnd) => Ending): TunnelEnd | null => {
    const flight = inFlight.get(id);
    if (flight === undefined) return null;
    inFlight.delete(id);
    const { end, responseBytes } = flight.ticket.settle();
    void complete(flight.rowId, { ...completion(end), responseBytes });
    return end;
  };

  const close = async () => {
    closing = true;
    try {
      await gate?.close();
      await server.stop().catch((e: unknown) => {
        // The gate closed mockttp's listening socket, which its own stop finds gone.
        if (!(e instanceof Error && "code" in e && e.code === "ERR_SERVER_NOT_RUNNING")) throw e;
      });
    } finally {
      // Cut with their connections; mockttp's own word of it may come too late.
      for (const id of [...inFlight.keys()]) settle(id, abandoned);
      await tunnel.close();
      ended.resolve({ kind: "closed" });
    }
  };

  try {
    await server.start(0);
    gate = await openGate(server, {
      socketPath: options.socketPath,
      credentialKey: options.credentialKey,
      limits: options.gate,
      admit: options.admit,
      refused: (refusal) => options.audit.refused({ ...refusal, bindings: [] }),
      failed: (id, { clientGone, status }) => {
        const reason = clientGone ? "client_aborted" : "upstream_error";
        const ended = settle(
          id,
          (end) => endedShort(end, status) ?? { kind: "failed", reason, status },
        );
        return match(ended)
          .returnType<EgressRefusalReason>()
          .with({ kind: "refused" }, ({ reason }) => reason)
          .with(
            null,
            { kind: P.union("open", "closed", "timeout", "too_large") },
            () => "upstream_error",
          )
          .exhaustive();
      },
    });
    await server
      .forAnyRequest()
      .matching((request) => subjectOf(options.credentialKey, request.tags) !== null)
      .always()
      .thenPassThrough({
        proxyConfig: () => ({ proxyUrl: proxyUrlOf(currentExchange.getStore()) }),
        additionalTrustedCAs: (options.upstreamCas ?? []).map((cert) => ({ cert })),
        beforeRequest: (request) =>
          judge({ ...options, tunnel, inFlight, complete, closing: () => closing }, request),
      });
    const missing = refusalReply("credential_missing");
    await server
      .forUnmatchedRequest()
      .always()
      .thenReply(missing.statusCode, missing.body, missing.headers);

    await server.on("response", ({ id, statusCode }) => {
      settle(id, (end) => endedShort(end, statusCode) ?? { kind: "forwarded", status: statusCode });
    });
    await server.on("abort", ({ id }) => {
      settle(id, abandoned);
    });
  } catch (e) {
    await close().catch((closing: unknown) => {
      log.warn(
        { err: loggableError(closing) },
        "closing an egress proxy that did not start failed",
      );
    });
    throw e;
  }
  return { socketPath: options.socketPath, ended: ended.promise, close };
}

function subjectOf(key: Uint8Array, tags: ReadonlyArray<string>): EgressSubject | null {
  const credential = credentialOfTags(tags);
  return credential === null ? null : verifyEgressCredential(key, credential).unwrapOr(null);
}

/** `beforeRequest`: the policy's decision, audited before anything is forwarded. */
async function judge(
  options: Pick<EgressProxyOptions, "audit" | "admit" | "secrets" | "credentialKey"> & {
    tunnel: PinTunnel;
    inFlight: Map<string, InFlight>;
    complete(rowId: string, completion: EgressCompletion): Promise<void>;
    closing(): boolean;
  },
  request: CompletedRequest,
) {
  const refuse = (reason: EgressRefusalReason) => ({ response: refusalReply(reason) });
  try {
    const subject = subjectOf(options.credentialKey, request.tags);
    const decision = decideEgress(
      {
        method: request.method,
        url: request.url,
        destination: { host: request.destination.hostname, port: request.destination.port },
        headers: request.rawHeaders,
        body: request.body.buffer,
      },
      subject === null ? { kind: "missing" } : await options.admit(subject),
      EGRESS_REQUEST_CAP_BYTES,
      (known, secret) => {
        if (!("runId" in known)) throw new Error("a bound secret of a subject without a run");
        return secretPlaceholder(options.credentialKey, known.runId, secret);
      },
    );
    return await match(decision)
      .with({ kind: "refuse", reason: "credential_missing" }, ({ reason }) => refuse(reason))
      .with({ kind: "refuse" }, async ({ subject: known, target, reason, bindings }) => {
        await options.audit.refused({ subject: known, target, reason, bindings });
        return refuse(reason);
      })
      .with({ kind: "shadow" }, async ({ subject: known, target, bindings }) => {
        await options.audit.shadowed({ subject: known, target, bindings });
        return { response: shadowReply() };
      })
      .with({ kind: "forward" }, async ({ subject: known, target, url, limits, ...placed }) => {
        const names = placed.sites.map(({ name }) => name);
        const misuses = usesOf("misuse", placed.misused);
        const values =
          names.length === 0 ? new Map<string, string>() : await options.secrets(known, names);
        if (values === null) {
          const reason = "credential_revoked";
          const bindings = [...usesOf("withheld", names), ...misuses];
          await options.audit.refused({ subject: known, target, reason, bindings });
          return refuse(reason);
        }
        const sent = substitute(url, placed.sites, values);
        if (sent.isErr()) {
          const reason = "credential_unavailable";
          const { unavailable } = sent.error;
          const bindings = [
            ...usesOf("unavailable", unavailable),
            ...usesOf(
              "withheld",
              names.filter((name) => !unavailable.includes(name)),
            ),
            ...misuses,
          ];
          await options.audit.refused({ subject: known, target, reason, bindings });
          return refuse(reason);
        }
        const exchange = currentExchange.getStore();
        if (exchange === undefined) throw new Error("an egress request outside its exchange");
        const rowId = await options.audit.begin({
          subject: known,
          target,
          requestBytes: request.body.buffer.byteLength,
          bindings: [...usesOf("substituted", names), ...misuses],
        });
        if (options.closing()) {
          // Its connection is cut, and `close` may have completed the rows in flight already.
          await options.complete(rowId, {
            kind: "failed",
            reason: "client_aborted",
            status: null,
            responseBytes: 0,
          });
          return refuse("unavailable");
        }
        exchange.ticket = options.tunnel.issue(limits);
        options.inFlight.set(request.id, { rowId, ticket: exchange.ticket });
        const headers = { ...request.headers, ...sent.value.headers };
        for (const name of ["keep-alive", "proxy-authorization"]) delete headers[name];
        return { url: sent.value.url, headers: { ...headers, connection: "close" } };
      })
      .exhaustive();
  } catch (e) {
    // No decision or no audit row: refused, never forwarded.
    log.error({ err: loggableError(e) }, "egress request refused: it could not be judged");
    return refuse("unavailable");
  }
}

/** Throws rather than answer none, which mockttp reads as a direct connection. */
function proxyUrlOf(exchange: EgressExchange | undefined): string {
  if (!exchange?.ticket) throw new Error("an egress request with no way out");
  return exchange.ticket.proxyUrl;
}

/** The end of a request whose connection went before any answer. */
function abandoned(end: TunnelEnd): Ending {
  return endedShort(end, null) ?? { kind: "failed", reason: "client_aborted", status: null };
}

type WithoutBytes<T> = T extends unknown ? Omit<T, "responseBytes"> : never;
type Ending = WithoutBytes<EgressCompletion>;

/**
 * How the tunnel ended a connection, or null when it did not. Its record
 * decides, never a response's headers, which are the upstream's to write.
 */
function endedShort(end: TunnelEnd, status: number | null): Ending | null {
  return match(end)
    .returnType<Ending | null>()
    .with({ kind: "open" }, { kind: "closed" }, () => null)
    .with({ kind: "refused", reason: "blocked_address" }, ({ reason }) => ({
      kind: "denied",
      reason,
      status: null,
    }))
    .with({ kind: "refused" }, () => ({ kind: "failed", reason: "upstream_error", status }))
    .with({ kind: "timeout" }, { kind: "too_large" }, ({ kind }) => ({
      kind: "failed",
      reason: kind,
      status,
    }))
    .exhaustive();
}
