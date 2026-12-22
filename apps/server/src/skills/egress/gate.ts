import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, Server, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { TLSSocket } from "node:tls";
import type { Mockttp } from "mockttp";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import { hostAllowed } from "../http-destination.js";
import {
  credentialOfAuthorization,
  type EgressSubject,
  verifyEgressCredential,
} from "./credential.js";
import { currentExchange, type EgressExchange } from "./exchange.js";
import { listenOnLoopback } from "./listen.js";
import {
  type EgressAdmission,
  type EgressTarget,
  egressTarget,
  hostOfAuthority,
} from "./policy.js";
import {
  EGRESS_REASON_HEADER,
  type EgressRefusalReason,
  rawRefusal,
  refusalReply,
} from "./reasons.js";

/**
 * The door in front of mockttp (design/skills.md → Egress proxy → The gate).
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
  port: number;
  credentialKey: Uint8Array;
  limits: GateLimits;
  admit(subject: EgressSubject): Promise<EgressAdmission>;
  /** Records a request or a `CONNECT` refused for a known subject. */
  refused(args: {
    subject: EgressSubject;
    target: EgressTarget;
    reason: Exclude<EgressRefusalReason, "credential_missing">;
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
  readonly port: number;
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
  /** The TCP connection under a socket mockttp layered on it. */
  const open = new Set<Socket>();
  const tunnels = new WeakSet<Duplex>();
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

  const judge = async (request: IncomingMessage, host: string | null): Promise<Verdict> => {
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
      .with({ kind: "admitted" }, ({ allow }) => {
        if (host !== null && !hostAllowed(host, allow)) {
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
  const judged = (request: IncomingMessage, host: string | null): Promise<Verdict> =>
    judge(request, host).catch((e: unknown) => {
      log.error({ err: loggableError(e) }, "egress admission failed; refusing the request");
      return { kind: "refuse", reason: "upstream_error", subject: null };
    });

  const refuse = async (
    socket: Duplex,
    { reason, subject }: Pick<Extract<Verdict, { kind: "refuse" }>, "reason" | "subject">,
    target: EgressTarget,
  ): Promise<void> => {
    if (subject === null || reason === "credential_missing") {
      log.debug("egress request refused: no valid credential");
    } else {
      await options.refused({ subject, target, reason }).catch((e: unknown) => {
        log.error({ err: loggableError(e) }, "recording a refused egress request failed");
      });
    }
    socket.end(rawRefusal(reason));
  };

  replaceListeners<[IncomingMessage, Duplex, Buffer]>(http, "connect", (inner, ...args) => {
    const [request, socket] = args;
    const authority = request.url ?? "";
    const host = hostOfAuthority(authority);
    socket.on("error", () => socket.destroy());
    void judged(request, host ?? "").then((verdict) =>
      match(verdict)
        .with({ kind: "refuse" }, (refusal) =>
          refuse(socket, refusal, { method: "CONNECT", origin: host ?? "", path: "" }),
        )
        .with({ kind: "pass" }, () => {
          if (socket.destroyed) return;
          tunnels.add(socket);
          inner(...args);
        })
        .exhaustive(),
    );
  });

  for (const event of ["request", "checkContinue", "checkExpectation"]) {
    replaceListeners<[IncomingMessage, ServerResponse]>(http, event, (inner, request, response) => {
      const exchange: EgressExchange = { ticket: null };
      guardResponse(request, response, exchange, options.failed);
      const handle = () => currentExchange.run(exchange, () => inner(request, response));
      // Inside a tunnel the `CONNECT` was judged, and the policy judges each request.
      const socket = request.socket;
      const inTunnel = socket instanceof TLSSocket || tunnels.has(socket);
      if (inTunnel && headerValues(request, "proxy-authorization").length === 0) {
        handle();
        return;
      }
      void judged(request, null).then((verdict) =>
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
      void judged(request, null).then((verdict) =>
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

  const front = createServer((socket) => {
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
  const port = await listenOnLoopback(front, options.port);

  return {
    port,
    close: async () => {
      const closed = new Promise<void>((done) => front.close(() => done()));
      for (const socket of open) socket.destroy();
      await closed;
    },
  };
}

const TLS_HANDSHAKE = 0x16;

function targetOf(request: IncomingMessage): EgressTarget {
  return egressTarget(request.method ?? "", request.url ?? "");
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

/** The TCP socket a request arrived on, under any TLS a tunnel added. */
function connectionUnder(socket: Duplex): Socket | null {
  let at: unknown = socket;
  while (at instanceof TLSSocket) at = Reflect.get(at, "_parent");
  return at instanceof Socket ? at : null;
}

/**
 * Corrects how mockttp ends a response it could not finish. It breaks one off
 * with a plain close, which reads as the end of a close-delimited body, so the
 * connection is reset instead. With nothing sent yet it answers a bare status
 * and the error's text, so the refusal's own reply goes out in their place.
 * An upstream's response loses the reason header, which is the proxy's to give.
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
    if (connection !== null && !connection.destroyed) connection.resetAndDestroy();
    return Reflect.apply(destroy, response, [error]);
  };
  response.writeHead = (...args: unknown[]) => {
    // Only mockttp's own failures come with a status message and no header list.
    const [, message, headers] = args;
    if (typeof message !== "string" || headers !== undefined) {
      const sent = exchange.ticket === null ? args : args.map(withoutReason);
      return Reflect.apply(writeHead, response, sent);
    }
    const reply = refusalReply(fail());
    response.end = () => Reflect.apply(end, response, []);
    return Reflect.apply(writeHead, response, [reply.statusCode, reply.headers]);
  };
}

/** `arg` without the reason header, when it is a flat header list. */
function withoutReason(arg: unknown): unknown {
  if (!Array.isArray(arg)) return arg;
  const isReason = (at: number) => String(arg[at]).toLowerCase() === EGRESS_REASON_HEADER;
  return arg.filter((_value, at) => !isReason(at - (at % 2)));
}
