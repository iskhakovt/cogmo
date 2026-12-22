import { randomBytes, timingSafeEqual } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { createServer, type IncomingMessage } from "node:http";
import { type AddressInfo, connect, isIP, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { err, ok, type Result } from "neverthrow";
import { isBlockedAddress } from "../../util/blocked-address.js";
import type { EgressClass } from "./credential.js";
import { type EgressRefusalReason, rawRefusal } from "./reasons.js";

/**
 * The egress proxy's one way out: a `CONNECT` server on loopback that
 * resolves the host itself, checks every address, and connects to one it
 * checked (design/skills.md → Egress proxy → Implementation). It counts and
 * times each connection, and resets the ones that pass a limit.
 */

export interface TunnelLimits {
  /** Upstream-to-client bytes, TLS overhead and headers included. */
  responseBytes: number;
  /** The connection's whole life. */
  connectionMs: number;
}

export interface PinTunnelOptions {
  limits: Readonly<Record<EgressClass, TunnelLimits>>;
  dnsTimeoutMs: number;
  connectTimeoutMs: number;
  /** Every address of a host, both families; throws or returns none when it has none. */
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

/** One `CONNECT`, as the audit reads it. */
export interface TunnelRecord {
  readonly class: EgressClass;
  readonly host: string;
  readonly openedAt: number;
  requestBytes: number;
  responseBytes: number;
  end: TunnelEnd;
}

export interface PinTunnel {
  /** The proxy URL that reaches the tunnel as `subjectClass`. */
  urlFor(subjectClass: EgressClass): string;
  /** Takes the oldest record of a connection to `host` opened at or after `since`. */
  claim(subjectClass: EgressClass, host: string, since: number): TunnelRecord | null;
  close(): Promise<void>;
}

/** Records nobody claimed, oldest dropped first: a client that left before its audit. */
const MAX_UNCLAIMED = 1_000;

export async function startPinTunnel(options: PinTunnelOptions): Promise<PinTunnel> {
  const token = randomBytes(32).toString("base64url");
  const resolve = options.resolve ?? resolveBothFamilies;
  const isBlocked = options.isBlocked ?? ((address) => isBlockedAddress(address, isIP(address)));
  const records: TunnelRecord[] = [];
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
    const subjectClass = classOf(request.headers["proxy-authorization"], token, options.limits);
    const authority = authorityOf(request.url ?? "");
    if (subjectClass === null || authority === null) {
      client.end(rawRefusal("credential_missing"));
      return;
    }
    const record: TunnelRecord = {
      class: subjectClass,
      host: authority.host,
      openedAt: performance.now(),
      requestBytes: 0,
      responseBytes: 0,
      end: { kind: "open" },
    };
    records.push(record);
    if (records.length > MAX_UNCLAIMED) records.shift();
    void open({ record, client, head, port: authority.port });
  });

  async function open(args: {
    record: TunnelRecord;
    client: Duplex;
    head: Buffer;
    port: number;
  }): Promise<void> {
    const { record, client, head, port } = args;
    const limits = options.limits[record.class];
    const life: { upstream: Socket | null } = { upstream: null };
    const cut = (end: TunnelEnd) => {
      if (record.end.kind === "open") record.end = end;
      if (life.upstream !== null) reset(life.upstream);
      reset(client);
    };
    const timer = setTimeout(() => cut({ kind: "timeout" }), limits.connectionMs);
    client.once("close", () => {
      clearTimeout(timer);
      if (record.end.kind === "open") record.end = { kind: "closed" };
      life.upstream?.destroy();
    });

    const refuse = (reason: "blocked_address" | "upstream_error") => {
      if (record.end.kind === "open") record.end = { kind: "refused", reason };
      client.end(rawRefusal(reason));
    };
    const addresses = await checkedAddresses(record.host);
    if (client.destroyed) return;
    if (addresses.isErr()) return refuse(addresses.error);
    const upstream = await connectToFirst(addresses.value, port, options.connectTimeoutMs);
    if (upstream === null) return client.destroyed ? undefined : refuse("upstream_error");
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    life.upstream = upstream;
    upstream.on("error", () => reset(client));
    upstream.once("close", () => client.end());
    client.write("HTTP/1.1 200 Connection established\r\n\r\n");
    forward(client, upstream, (bytes) => {
      record.requestBytes += bytes;
      return true;
    });
    forward(upstream, client, (bytes) => {
      record.responseBytes += bytes;
      if (record.responseBytes <= limits.responseBytes) return true;
      cut({ kind: "too_large" });
      return false;
    });
    if (head.length > 0) client.unshift(head);
  }

  async function checkedAddresses(
    host: string,
  ): Promise<Result<ReadonlyArray<string>, "blocked_address" | "upstream_error">> {
    let addresses: ReadonlyArray<string>;
    try {
      addresses = isIP(host) === 0 ? await resolve(host, options.dnsTimeoutMs) : [host];
    } catch {
      // A name that does not resolve: the reply and the record say so.
      return err("upstream_error");
    }
    if (addresses.length === 0) return err("upstream_error");
    return addresses.some(isBlocked) ? err("blocked_address") : ok(addresses);
  }

  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", fail);
      done();
    });
  });
  const { port } = server.address() as AddressInfo;

  return {
    urlFor: (subjectClass) => `http://${subjectClass}:${token}@127.0.0.1:${port}`,
    claim: (subjectClass, host, since) => {
      const at = records.findIndex(
        (r) => r.class === subjectClass && r.host === host && r.openedAt >= since,
      );
      return at === -1 ? null : (records.splice(at, 1)[0] ?? null);
    },
    close: async () => {
      const closed = new Promise<void>((done) => server.close(() => done()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

/** The class a `Proxy-Authorization` names, once its token is this tunnel's. */
function classOf(
  authorization: string | undefined,
  token: string,
  limits: PinTunnelOptions["limits"],
): EgressClass | null {
  const basic = /^Basic (\S+)$/i.exec(authorization ?? "")?.[1];
  if (basic === undefined) return null;
  const [user, given = ""] = Buffer.from(basic, "base64").toString("utf8").split(":");
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return user === "run" && user in limits ? user : null;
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
): Promise<Socket | null> {
  for (const host of addresses) {
    const socket = await connectOnce(host, port, timeoutMs);
    if (socket !== null) return socket;
  }
  return null;
}

function connectOnce(host: string, port: number, timeoutMs: number): Promise<Socket | null> {
  return new Promise((done) => {
    const socket = connect({ host, port });
    const settle = (connected: boolean) => {
      clearTimeout(timer);
      socket.removeAllListeners();
      if (!connected) {
        socket.on("error", () => undefined);
        socket.destroy();
      }
      done(connected ? socket : null);
    };
    const timer = setTimeout(() => settle(false), timeoutMs);
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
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
