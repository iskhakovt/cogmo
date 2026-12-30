import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, Server, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { TLSSocket } from "node:tls";
import type { Mockttp } from "mockttp";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import { runUntraced } from "../../util/untraced.js";
import { type Destination, destinationAllowed } from "../http-destination.js";
import {
  credentialOfAuthorization,
  type EgressSubject,
  verifyEgressCredential,
} from "./credential.js";
import { currentExchange, type EgressExchange } from "./exchange.js";
import { listenOnSocket } from "./listen.js";
import {
  destinationOfAuthority,
  type EgressAdmission,
  type EgressTarget,
  egressTarget,
} from "./policy.js";
import {
  EGRESS_REASON_HEADER,
  type EgressRefusalReason,
  isRecordedRefusal,
  type RecordedRefusalReason,
  rawRefusal,
  refusalReply,
} from "./reasons.js";

/**
 * The door in front of mockttp (design/skills-egress.md → Egress proxy → The gate).
 * mockttp binds every interface, answers a `CONNECT` and mints a leaf before
 * any rule runs, and has no connection cap, so Cogmo owns the listening socket
 * and lets a connection through only with an admitted credential.
 *
 * mockttp has no option for any of it, so this reaches its server objects by
 * name. `partsOf` throws when one is not where it was, which keeps the listener
 * from starting; the version is pinned exactly for the same reason.
 */

const log = logger.child({ component: "skills.egress" });

export interface GateLimits {
  /** Open connections, over every client. */
  connections: number;
  /** Open connections one credential holds. */
  connectionsPerCredential: number;
  /** How long a connection may go without an admitted credential. */
  unauthenticatedMs: number;
}

export interface GateOptions {
  socketPath: string;
  credentialKey: Uint8Array;
  limits: GateLimits;
  admit(subject: EgressSubject): Promise<EgressAdmission>;
  /** Records a request or a `CONNECT` refused for a known subject. */
  refused(args: {
    subject: EgressSubject;
    target: EgressTarget;
    reason: RecordedRefusalReason;
  }): Promise<void>;
  /** A forwarded request that ended short of a whole response; what to answer if nothing was sent. */
  failed(requestId: string, how: BrokenResponse): EgressRefusalReason;
}

export interface BrokenResponse {
  clientGone: boolean;
  /** The upstream's status, when its response had begun. */
  status: number | null;
}

export interface Gate {
  /** Stops listening and destroys every open connection. */
  close(): Promise<void>;
}

type Verdict =
  | { kind: "pass"; subject: EgressSubject }
  | { kind: "refuse"; reason: EgressRefusalReason; subject: EgressSubject | null };

/** Opens the gate over a started mockttp server, whose own listening socket it closes. */
export async function openGate(server: Mockttp, options: GateOptions): Promise<Gate> {
  const { combined, http, http2 } = partsOf(server);
  await new Promise<void>((done) => combined.close(() => done()));

  // Cleartext HTTP/2 reaches mockttp whatever its `http2` option says, which
  // only stops TLS from offering it.
  http2.removeAllListeners("connection");
  http2.on("connection", (socket: Duplex) => socket.destroy());

  const { credentialKey, limits } = options;
  // Node hides the header lines past its count from the policy and still obeys
  // them; their size stays bounded.
  Reflect.set(http, "maxHeadersCount", 0);

  const open = new Set<Socket>();
  /** What each open tunnel's `CONNECT` was admitted for, by its connection. */
  const tunnels = new WeakMap<Socket, { subject: EgressSubject; authority: string }>();
  const used = new WeakSet<Duplex>();
  const holders = new Map<string, Set<Socket>>();
  const deadlines = new WeakMap<Socket, NodeJS.Timeout>();

  /** Counts `socket` against `credential`, once; false when it already holds its share. */
  const hold = (credential: string, socket: Socket): boolean => {
    const held = holders.get(credential) ?? new Set<Socket>();
    if (socket.destroyed) return false;
    if (held.has(socket)) return true;
    if (held.size >= limits.connectionsPerCredential) return false;
    held.add(socket);
    holders.set(credential, held);
    socket.once("close", () => {
      held.delete(socket);
      if (held.size === 0) holders.delete(credential);
    });
    return true;
  };

  /** `tunnel` is where a `CONNECT` leads; a plain request's destination is the policy's to judge. */
  const judge = async (request: IncomingMessage, tunnel: Destination | null): Promise<Verdict> => {
    const [authorization, ...others] = headerValues(request, "proxy-authorization");
    const credential =
      authorization === undefined || others.length > 0
        ? null
        : credentialOfAuthorization(authorization);
    const subject =
      credential === null ? null : verifyEgressCredential(credentialKey, credential).unwrapOr(null);
    if (credential === null || subject === null) {
      return { kind: "refuse", reason: "credential_missing", subject: null };
    }
    const admission = await options.admit(subject);
    return match(admission)
      .returnType<Verdict>()
      .with({ kind: "missing" }, () => ({
        kind: "refuse",
        reason: "credential_missing",
        subject: null,
      }))
      .with({ kind: "revoked" }, () => ({ kind: "refuse", reason: "credential_revoked", subject }))
      .with({ kind: P.union("admitted", "shadow_only") }, ({ allow }) => {
        if (tunnel !== null && !destinationAllowed(tunnel, allow, "web")) {
          return { kind: "refuse", reason: "host_not_allowed", subject };
        }
        const socket = connectionUnder(request.socket);
        if (socket === null || !hold(credential, socket)) {
          return { kind: "refuse", reason: "over_limit", subject };
        }
        clearTimeout(deadlines.get(socket));
        return { kind: "pass", subject };
      })
      .exhaustive();
  };

  /** `judge`, with a failure to decide refused. */
  const judged = (request: IncomingMessage, tunnel: Destination | null): Promise<Verdict> =>
    judge(request, tunnel).catch((e: unknown) => {
      log.error({ err: loggableError(e) }, "egress admission failed; refusing the request");
      return { kind: "refuse", reason: "unavailable", subject: null };
    });

  /** Inside a tunnel its `CONNECT` was judged, and a second credential is one too many. */
  const judgedRequest = async (request: IncomingMessage): Promise<Verdict> => {
    const tunnel = tunnelOf(request.socket);
    if (tunnel === undefined) return judged(request, null);
    return headerValues(request, "proxy-authorization").length === 0
      ? { kind: "pass", subject: tunnel.subject }
      : { kind: "refuse", reason: "credential_missing", subject: null };
  };

  const tunnelOf = (socket: Duplex) => {
    const connection = connectionUnder(socket);
    return connection === null ? undefined : tunnels.get(connection);
  };

  /** What `request` asks for, a path alone being its tunnel's. */
  const targetOf = (request: IncomingMessage): EgressTarget => {
    const { method = "", url = "", socket } = request;
    const tunnel = url.startsWith("/") ? tunnelOf(socket) : undefined;
    const scheme = socket instanceof TLSSocket ? "https" : "http";
    return egressTarget(method, tunnel ? `${scheme}://${tunnel.authority}${url}` : url);
  };

  /**
   * Whether `socket` carries its first request. A connection has one: a reply
   * to a pipelined second could land inside the first one's.
   */
  const isFirst = (socket: Duplex): boolean => {
    if (used.has(socket)) {
      drop(socket);
      return false;
    }
    used.add(socket);
    return true;
  };

  const refuse = async (
    socket: Duplex,
    { reason, subject }: Pick<Extract<Verdict, { kind: "refuse" }>, "reason" | "subject">,
    target: EgressTarget,
  ): Promise<void> => {
    let answer = reason;
    if (subject !== null && isRecordedRefusal(reason)) {
      try {
        await options.refused({ subject, target, reason });
      } catch (e) {
        log.error({ err: loggableError(e) }, "recording a refused egress request failed");
        answer = "unavailable";
      }
    } else {
      // At `debug`, so a stray client cannot fill the log.
      log.debug({ reason }, "egress request refused without a row");
    }
    socket.end(rawRefusal(answer));
  };

  // Past `http.Server.prototype.emit`, which telemetry patches: a span would
  // hold a request's path, and the listeners it wraps fail mockttp's capture
  // of the body.
  http.emit = EventEmitter.prototype.emit;
  replaceListeners<[IncomingMessage, Duplex, Buffer]>(http, "connect", (inner, ...args) => {
    const [request, socket] = args;
    const authority = request.url ?? "";
    // A tunnel is for TLS, whose default port mockttp takes too.
    const destination = destinationOfAuthority(authority, 443);
    socket.on("error", () => socket.destroy());
    if (used.has(socket) || tunnelOf(socket) !== undefined) {
      drop(socket);
      return;
    }
    void judged(request, destination ?? NOWHERE).then((verdict) =>
      match(verdict)
        .with({ kind: "refuse" }, (refusal) =>
          refuse(socket, refusal, {
            method: "CONNECT",
            origin: destination === null ? "" : authority,
            path: "",
          }),
        )
        .with({ kind: "pass" }, ({ subject }) => {
          const connection = connectionUnder(socket);
          if (connection === null || connection.destroyed) return;
          tunnels.set(connection, { subject, authority });
          inner(...args);
        })
        .exhaustive(),
    );
  });

  for (const event of ["request", "checkContinue", "checkExpectation"]) {
    replaceListeners<[IncomingMessage, ServerResponse]>(http, event, (inner, request, response) => {
      const { socket } = request;
      if (!isFirst(socket)) return;
      const exchange: EgressExchange = { ticket: null };
      guardResponse(request, response, exchange, options.failed);
      const handle = () =>
        currentExchange.run(exchange, () => runUntraced(() => inner(request, response)));
      void judgedRequest(request).then((verdict) =>
        match(verdict)
          // Before mockttp reads the body, so an unauthenticated one is never held.
          .with({ kind: "refuse" }, (refusal) => refuse(socket, refusal, targetOf(request)))
          .with({ kind: "pass" }, handle)
          .exhaustive(),
      );
    });
  }

  replaceListeners<[IncomingMessage, Duplex, Buffer]>(
    http,
    "upgrade",
    (_inner, request, socket) => {
      socket.on("error", () => socket.destroy());
      if (!isFirst(socket)) return;
      void judgedRequest(request).then((verdict) =>
        refuse(
          socket,
          match(verdict)
            .with({ kind: "refuse" }, (refusal) => refusal)
            .with({ kind: "pass" }, ({ subject }) => ({ reason: "not_http", subject }) as const)
            .exhaustive(),
          targetOf(request),
        ),
      );
    },
  );

  // mockttp writes its `400` straight to the socket, inside a response under way.
  replaceListeners<[Error, Duplex]>(combined, "clientError", (_inner, _error, socket) => {
    drop(socket);
  });

  const front = createServer((socket) => {
    // mockttp reads the port a request arrived on, and without one asks for its
    // own server's, which the gate has closed: it then answers a bare `400`. A
    // Unix socket has none, and only a request that names no host would use it.
    Object.defineProperty(socket, "localPort", { value: 0, writable: true, configurable: true });
    open.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(deadlines.get(socket));
      open.delete(socket);
    });
    deadlines.set(
      socket,
      setTimeout(() => socket.destroy(), limits.unauthenticatedMs),
    );
    socket.once("readable", () => {
      const first: Buffer | null = socket.read();
      // TLS outside a tunnel has no credential, and its handshake mints a leaf.
      if (first === null || first[0] === TLS_HANDSHAKE) {
        socket.destroy();
        return;
      }
      socket.unshift(first);
      combined.emit("connection", socket);
    });
  });
  front.maxConnections = limits.connections;
  await listenOnSocket(front, options.socketPath);

  return {
    close: async () => {
      const closed = new Promise<void>((done) => front.close(() => done()));
      for (const socket of open) socket.destroy();
      await closed;
    },
  };
}

const TLS_HANDSHAKE = 0x16;

/** The destination of a `CONNECT` that names none, which no allowlist admits. */
const NOWHERE: Destination = { host: "", port: 0 };

/** Cuts the connection under `socket`; a body under way stays without the end its framing gives it (`framed`). */
function drop(socket: Duplex): void {
  const connection = connectionUnder(socket);
  connection?.destroy();
  socket.destroy();
}

function headerValues(request: IncomingMessage, wanted: string): string[] {
  return request.rawHeaders.filter(
    (_value, at, all) => at % 2 === 1 && all[at - 1]?.toLowerCase() === wanted,
  );
}

/** mockttp's combined server, and the HTTP/1 and HTTP/2 servers it hands connections to. */
function partsOf(server: Mockttp): { combined: Server; http: Server; http2: Server } {
  const combined = serverAt(server, "server");
  return {
    combined,
    http: serverAt(combined, "_httpServer"),
    http2: serverAt(combined, "_http2Server"),
  };
}

function serverAt(owner: object, field: string): Server {
  const value: unknown = Reflect.get(owner, field);
  if (!(value instanceof Server)) {
    throw new Error(`mockttp's '${field}' is not a server; the egress gate does not fit it`);
  }
  return value;
}

/** Puts `handler` in place of `event`'s listeners, which it gets as `inner`. */
function replaceListeners<A extends unknown[]>(
  server: Server,
  event: string,
  handler: (inner: (...args: A) => void, ...args: A) => void,
): void {
  const listeners = server.listeners(event);
  if (listeners.length === 0) {
    throw new Error(`mockttp listens for no '${event}'; the egress gate does not fit it`);
  }
  server.removeAllListeners(event);
  const inner = (...args: A) => {
    for (const listener of listeners) Reflect.apply(listener, server, args);
  };
  server.on(event, (...args: A) => handler(inner, ...args));
}

/** The gate's own connection a request arrived on, under any TLS a tunnel added. */
function connectionUnder(socket: Duplex): Socket | null {
  let at: unknown = socket;
  while (at instanceof TLSSocket) at = Reflect.get(at, "_parent");
  return at instanceof Socket ? at : null;
}

/**
 * Corrects how mockttp ends a response it could not finish. With nothing sent
 * yet it answers a bare status and the error's text, so the refusal's own reply
 * goes out in their place. An upstream's response loses the reason header,
 * which is the proxy's to give, closes its connection, which carries one
 * request, and is framed, so that one broken off does not read as whole.
 */
function guardResponse(
  request: IncomingMessage,
  response: ServerResponse,
  exchange: EgressExchange,
  failed: GateOptions["failed"],
): void {
  const connection = connectionUnder(request.socket);
  const { destroy, writeHead, end } = response;
  const fail = () =>
    failed(String(Reflect.get(response, "id")), {
      clientGone: connection === null || connection.destroyed,
      status: response.headersSent ? response.statusCode : null,
    });

  response.destroy = (error) => {
    fail();
    connection?.destroy();
    return Reflect.apply(destroy, response, [error]);
  };
  response.writeHead = (...args: unknown[]) => {
    // Only mockttp's own failures come with a status message and no header list.
    const [status, message, headers] = args;
    if (typeof message !== "string" || headers !== undefined) {
      const chunkable = mayBeChunked(request, status);
      const sent =
        exchange.ticket === null
          ? args
          : args.map((arg) => (Array.isArray(arg) ? forwardedHeaders(arg, chunkable) : arg));
      return Reflect.apply(writeHead, response, sent);
    }
    const reply = refusalReply(fail());
    response.end = () => Reflect.apply(end, response, []);
    return Reflect.apply(writeHead, response, [reply.statusCode, reply.headers]);
  };
}

const DROPPED_HEADERS = new Set([EGRESS_REASON_HEADER, "connection", "keep-alive"]);

/** The flat header list a forwarded response goes out with, given its upstream's. */
function forwardedHeaders(
  upstream: ReadonlyArray<unknown>,
  chunkable: boolean,
): ReadonlyArray<unknown> {
  const isDropped = (at: number) => DROPPED_HEADERS.has(String(upstream[at]).toLowerCase());
  const kept = upstream.filter((_value, at) => !isDropped(at - (at % 2)));
  return [...framed(kept, chunkable), "Connection", "close"];
}

/**
 * `headers` with a body that would run to the end of the connection chunked
 * instead. A Unix socket has no reset, so the end of a connection looks the
 * same whether the body was whole or cut; a chunked one lacks its last chunk.
 */
function framed(headers: ReadonlyArray<unknown>, chunkable: boolean): ReadonlyArray<unknown> {
  const valuesOf = (wanted: string) =>
    headers.filter((_v, at) => at % 2 === 1 && String(headers[at - 1]).toLowerCase() === wanted);
  // The whole coding, as a client reads it: `x-chunked` marks no end.
  const lastCoding = String(valuesOf("transfer-encoding").at(-1) ?? "")
    .split(",")
    .at(-1);
  const delimited =
    valuesOf("content-length").length > 0 || lastCoding?.trim().toLowerCase() === "chunked";
  return delimited || !chunkable ? headers : [...headers, "Transfer-Encoding", "chunked"];
}

/** Whether the answer to `request` has a body, and a client that reads chunks. */
function mayBeChunked(request: IncomingMessage, status: unknown): boolean {
  return (
    request.httpVersion === "1.1" && request.method !== "HEAD" && status !== 204 && status !== 304
  );
}
