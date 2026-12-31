import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { createServer, type IncomingMessage } from "node:http";
import { connect, isIP, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { err, ok, type Result } from "neverthrow";
import { logger } from "../../logger.js";
import { isBlockedAddress } from "../../util/blocked-address.js";
import { loggableError } from "../../util/loggable-error.js";
import { listenOnLoopback } from "./listen.js";
import { type EgressRefusalReason, rawRefusal } from "./reasons.js";

/**
 * The egress proxy's one way out: a `CONNECT` server on loopback that
 * resolves the host itself, checks every address, and connects to one it
 * checked (design/skills-egress.md → Egress proxy → Per request). It counts and
 * times each connection, and resets the ones that pass a limit.
 */

const log = logger.child({ component: "skills.egress" });

/**
 * `run`: a wasm-tier run, whose only client is `ctx.http`. `container_run`: a
 * container-tier run, whose own sockets have no other limit. `populate`: a
 * dependency install, a run's or a register's.
 */
export const EGRESS_LIMITS_KEYS = ["run", "container_run", "populate"] as const;
export type EgressLimitsKey = (typeof EGRESS_LIMITS_KEYS)[number];

export interface TunnelLimits {
  /** Upstream-to-client bytes, TLS overhead and headers included. */
  responseBytes: number;
  /** The connection's whole life. */
  connectionMs: number;
}

export interface PinTunnelOptions {
  limits: Readonly<Record<EgressLimitsKey, TunnelLimits>>;
  dnsTimeoutMs: number;
  connectTimeoutMs: number;
  /** Every address of a host, both families; none when it has none. */
  resolve?: (host: string, timeoutMs: number) => Promise<ReadonlyArray<string>>;
  /** Tests stand in for the address guard to reach a listener on loopback. */
  isBlocked?: (address: string) => boolean;
}

export type TunnelEnd =
  | { kind: "open" }
  | { kind: "closed" }
  | { kind: "refused"; reason: Extract<EgressRefusalReason, "blocked_address" | "upstream_error"> }
  | { kind: "timeout" }
  | { kind: "too_large" };

/** What became of a ticket's connection. */
export interface TunnelRecord {
  responseBytes: number;
  end: TunnelEnd;
}

/** The right to one connection through the tunnel. */
export interface TunnelTicket {
  /** The proxy URL that spends it. */
  readonly proxyUrl: string;
  /** Voids it, or stops its connection if still being opened; tells what became of it. */
  settle(): TunnelRecord;
}

export interface PinTunnel {
  issue(limits: EgressLimitsKey): TunnelTicket;
  close(): Promise<void>;
}

/** An unspent or open ticket's side of the tunnel. */
interface Passage extends TunnelRecord {
  limits: TunnelLimits;
  /** Aborted once nobody waits for the connection to open. */
  opening: AbortController;
}

export async function startPinTunnel(options: PinTunnelOptions): Promise<PinTunnel> {
  const resolve = options.resolve ?? resolveBothFamilies;
  const isBlocked = options.isBlocked ?? ((address) => isBlockedAddress(address, isIP(address)));
  const unspent = new Map<string, Passage>();
  const sockets = new Set<Duplex>();

  const server = createServer((_request, response) => {
    response.writeHead(405, { connection: "close" }).end();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("connect", (request: IncomingMessage, client: Duplex, head: Buffer) => {
    const ticket = ticketOf(request.headers["proxy-authorization"]);
    const passage = unspent.get(ticket);
    unspent.delete(ticket);
    const authority = authorityOf(request.url ?? "");
    if (passage === undefined || authority === null) {
      client.end(rawRefusal("credential_missing"));
      return;
    }
    open({ passage, client, head, ...authority }).catch((e: unknown) => {
      log.error({ err: loggableError(e) }, "an egress connection failed to open; dropping it");
      if (passage.end.kind === "open") passage.end = { kind: "refused", reason: "upstream_error" };
      reset(client);
    });
  });

  async function open(args: {
    passage: Passage;
    client: Duplex;
    head: Buffer;
    host: string;
    port: number;
  }): Promise<void> {
    const { passage, client, head, host, port } = args;
    const { opening, limits } = passage;
    const life: { upstream: Socket | null } = { upstream: null };
    const cut = (end: TunnelEnd) => {
      if (passage.end.kind === "open") passage.end = end;
      opening.abort();
      if (life.upstream !== null) reset(life.upstream);
      reset(client);
    };
    const timer = setTimeout(() => cut({ kind: "timeout" }), limits.connectionMs);
    client.once("close", () => {
      clearTimeout(timer);
      if (passage.end.kind === "open") passage.end = { kind: "closed" };
      opening.abort();
      life.upstream?.destroy();
    });

    // Node leaves a half-closed connection open, so a client that left shows as its end.
    client.once("end", () => {
      if (life.upstream === null) client.destroy();
    });

    const refuse = (reason: "blocked_address" | "upstream_error") => {
      if (passage.end.kind === "open") passage.end = { kind: "refused", reason };
      client.end(rawRefusal(reason));
    };
    const addresses = await checkedAddresses(host);
    if (opening.signal.aborted) return void client.destroy();
    if (addresses.isErr()) return refuse(addresses.error);
    const upstream = await connectToFirst(
      addresses.value,
      port,
      options.connectTimeoutMs,
      opening.signal,
    );
    if (upstream === null) return client.destroyed ? undefined : refuse("upstream_error");
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    life.upstream = upstream;
    upstream.on("error", () => reset(client));
    upstream.once("close", () => client.end());
    client.write("HTTP/1.1 200 Connection established\r\n\r\n");
    forward(client, upstream, () => true);
    forward(upstream, client, (bytes) => {
      passage.responseBytes += bytes;
      if (passage.responseBytes <= limits.responseBytes) return true;
      cut({ kind: "too_large" });
      return false;
    });
    if (head.length > 0) client.unshift(head);
  }

  async function checkedAddresses(
    host: string,
  ): Promise<Result<ReadonlyArray<string>, "blocked_address" | "upstream_error">> {
    const addresses = isIP(host) === 0 ? await resolve(host, options.dnsTimeoutMs) : [host];
    if (addresses.length === 0) return err("upstream_error");
    return addresses.some(isBlocked) ? err("blocked_address") : ok(addresses);
  }

  const port = await listenOnLoopback(server);

  return {
    issue: (key) => {
      const ticket = randomBytes(32).toString("base64url");
      const passage: Passage = {
        limits: options.limits[key],
        opening: new AbortController(),
        responseBytes: 0,
        end: { kind: "open" },
      };
      unspent.set(ticket, passage);
      return {
        proxyUrl: `http://egress:${ticket}@127.0.0.1:${port}`,
        settle: () => {
          unspent.delete(ticket);
          passage.opening.abort();
          return { responseBytes: passage.responseBytes, end: passage.end };
        },
      };
    },
    close: async () => {
      const closed = new Promise<void>((done) => server.close(() => done()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

/** The ticket a `Proxy-Authorization` carries, empty when it carries none. */
function ticketOf(authorization: string | undefined): string {
  const basic = /^Basic (\S+)$/i.exec(authorization ?? "")?.[1] ?? "";
  return Buffer.from(basic, "base64").toString("utf8").split(":")[1] ?? "";
}

function authorityOf(target: string): { host: string; port: number } | null {
  const parsed = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(target);
  const host = parsed?.[1] ?? parsed?.[2];
  const port = Number(parsed?.[3]);
  return host === undefined || port < 1 || port > 65_535 ? null : { host, port };
}

/** The resolver, not `getaddrinfo`: no threadpool and no `/etc/hosts`. */
async function resolveBothFamilies(
  host: string,
  timeoutMs: number,
): Promise<ReadonlyArray<string>> {
  const resolver = new Resolver();
  const timer = setTimeout(() => resolver.cancel(), timeoutMs);
  try {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return [v4, v6].flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []));
  } finally {
    clearTimeout(timer);
  }
}

async function connectToFirst(
  addresses: ReadonlyArray<string>,
  port: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Socket | null> {
  for (const host of addresses) {
    if (signal.aborted) return null;
    const socket = await connectOnce(host, port, timeoutMs, signal);
    if (socket !== null) return socket;
  }
  return null;
}

function connectOnce(
  host: string,
  port: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Socket | null> {
  return new Promise((done) => {
    const socket = connect({ host, port });
    const settle = (connected: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abandon);
      socket.removeAllListeners();
      if (!connected) {
        socket.on("error", () => undefined);
        socket.destroy();
      }
      done(connected ? socket : null);
    };
    const abandon = () => settle(false);
    const timer = setTimeout(abandon, timeoutMs);
    signal.addEventListener("abort", abandon);
    socket.once("connect", () => settle(true));
    socket.once("error", abandon);
  });
}

/** Copies `from` to `to` with backpressure while `count` accepts each chunk's size. */
function forward(from: Duplex, to: Duplex, count: (bytes: number) => boolean): void {
  from.on("data", (chunk: Buffer) => {
    if (!count(chunk.length) || to.destroyed) return;
    if (!to.write(chunk)) from.pause();
  });
  to.on("drain", () => from.resume());
  from.once("end", () => to.end());
}

/** Ends a connection with a reset, so its peer never reads the cut as a complete body. */
function reset(socket: Duplex): void {
  if (socket instanceof Socket && !socket.destroyed) socket.resetAndDestroy();
  else socket.destroy();
}
