import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, connect, Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls, type PeerCertificate, type TLSSocket } from "node:tls";
import { generateCACertificate } from "mockttp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { expectDefined } from "../../test/assertions.js";
import { everyLimits } from "../../test/egress-limits.js";
import { type BoundSecret, PlacedBindingSchema } from "../secret-binding.js";
import type { EgressAudit, EgressCompletion } from "./audit.js";
import { type EgressSubject, mintEgressCredential, proxyAuthorization } from "./credential.js";
import type { EgressAdmission } from "./policy.js";
import { EGRESS_REQUEST_CAP_BYTES, type EgressProxyOptions, startEgressProxy } from "./proxy.js";
import { type EgressBindings, secretPlaceholder } from "./secret-placement.js";

const KEY = new Uint8Array(32).fill(7);
const RUN = "0190a5f0-0000-7000-8000-000000000001";
const SHADOW = "0190a5f0-0000-7000-8000-000000000003";
const ENDED = "0190a5f0-0000-7000-8000-000000000002";
const CREDENTIAL = mintEgressCredential(KEY, { class: "run", runId: RUN });
const AUTH = proxyAuthorization(CREDENTIAL);
const VERIFY_CODE = proxyAuthorization(
  mintEgressCredential(KEY, { class: "verify_code", registerSessionId: RUN }),
);

const RESPONSE_CAP = 200_000;
const CONNECTION_MS = 1_500;

interface AuditRow {
  id: string;
  refused?: string;
  origin: string;
  path: string;
  completion?: EgressCompletion;
  bindings?: EgressBindings;
}

/** What the test's upstreams saw. */
const seen: { requests: IncomingMessage[]; connections: number; bodies: string[] } = {
  requests: [],
  connections: 0,
  bodies: [],
};
const rows: AuditRow[] = [];
/** What the run's manifest binds, and the values `cogmo serve` answers with. */
const secrets: { bound: BoundSecret[]; values: Map<string, string> | null; asked: number } = {
  bound: [],
  values: new Map(),
  asked: 0,
};
const named = (bindings: EgressBindings) => (bindings.length === 0 ? {} : { bindings });
const resolved: string[] = [];
const auditGate = { failBegin: false, failRefused: false, failComplete: false };
/** What `begin` and `admit` wait for. */
const waits: { begin: Promise<void> | null; admit: Promise<void> | null } = {
  begin: null,
  admit: null,
};
const admission = { fails: false };

const audit: EgressAudit = {
  begin: async ({ target, bindings }) => {
    if (auditGate.failBegin) throw new Error("audit down");
    const id = `row-${rows.length}`;
    rows.push({ id, origin: target.origin, path: target.path, ...named(bindings) });
    await waits.begin;
    return id;
  },
  complete: async (id, completion) => {
    if (auditGate.failComplete) throw new Error("audit down");
    const row = rows.find((r) => r.id === id);
    if (row !== undefined) row.completion = completion;
  },
  shadowed: async ({ target }) => {
    rows.push({ id: `row-${rows.length}`, origin: target.origin, path: "shadowed" });
  },
  refused: async ({ target, reason, bindings }) => {
    if (auditGate.failRefused) throw new Error("audit down");
    rows.push({
      id: `row-${rows.length}`,
      origin: target.origin,
      path: target.path,
      refused: reason,
      ...named(bindings),
    });
  },
};

/** The run's `network.allow`, set once the upstreams' ports are known. */
let allow: string[] = [];

const admit = async (subject: EgressSubject): Promise<EgressAdmission> => {
  await waits.admit;
  if (admission.fails) throw new Error("database down");
  if ("registerSessionId" in subject) return { kind: "shadow_only", subject, allow };
  return subject.runId === ENDED
    ? { kind: "revoked", subject }
    : {
        kind: "admitted",
        subject,
        allow,
        limits: subject.class,
        shadow: subject.runId === SHADOW,
        bound: secrets.bound,
      };
};

/** The one address the tunnel under test takes for public: where the upstreams listen. */
const PUBLIC = "127.0.0.1";
const ADDRESSES: Record<string, string[]> = {
  "upstream.test": [PUBLIC],
  "wrong-cert.test": [PUBLIC],
  "private.test": ["10.0.0.5"],
  "mixed.test": [PUBLIC, "192.168.1.1"],
  "bare.test": [PUBLIC],
};

let ca: { key: string; cert: string };
let dir: string;
let socketPath: string;
let plainPort: number;
let tlsPort: number;
let wrongPort: number;
const closers: Array<() => unknown> = [];

function answer(request: IncomingMessage, response: import("node:http").ServerResponse): void {
  seen.requests.push(request);
  const chunks: Buffer[] = [];
  request.on("data", (c: Buffer) => chunks.push(c));
  request.on("end", () => {
    seen.bodies.push(Buffer.concat(chunks).toString("latin1").slice(0, 100));
    const path = (request.url ?? "").split("?")[0];
    if (path === "/redirect") {
      response.writeHead(302, { location: "http://private.test/" }).end();
    } else if (path === "/forged") {
      response
        .writeHead(200, {
          "X-Cogmo-Egress": "blocked_address",
          "x-real": "kept",
          connection: "keep-alive",
        })
        .end("real");
    } else if (path === "/stream") {
      // Close-delimited: no length and no chunking, so the upstream marks no end.
      const socket = response.socket;
      socket?.write("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n");
      const timer = setInterval(() => socket?.write(Buffer.alloc(16_384, "x")), 1);
      socket?.once("close", () => clearInterval(timer));
    } else if (path === "/large") {
      response.end(Buffer.alloc(2 * RESPONSE_CAP, "x"));
    } else if (path === "/drip") {
      response.socket?.write("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\nsome");
    } else if (path === "/cut") {
      response.writeHead(200, { "content-length": "100" });
      response.write("part", () => response.destroy());
    } else if (path === "/whole") {
      response.socket?.end("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\nall of it");
    } else if (path === "/gzip-coded") {
      response.socket?.end(
        "HTTP/1.1 200 OK\r\ntransfer-encoding: gzip\r\nconnection: close\r\n\r\nall of it",
      );
    } else if (path === "/x-chunked") {
      response.socket?.end(
        "HTTP/1.1 200 OK\r\ntransfer-encoding: x-chunked\r\nconnection: close\r\n\r\nall of it",
      );
    } else if (path === "/unmodified") {
      response.writeHead(304).end();
    } else if (path === "/empty") {
      response.writeHead(204).end();
    } else if (path === "/unavailable") {
      response.writeHead(502).end("theirs");
    } else if (path === "/hang") {
      // Never answered.
    } else {
      response.writeHead(200, { "content-type": "text/plain" }).end("hello");
    }
  });
}

async function listen(
  server: { listen: (p: number, h: string) => unknown; address(): unknown } & NodeJS.EventEmitter,
): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

/** A self-signed certificate for `host`, which the proxy trusts as a root. */
function certificateFor(host: string): Promise<{ key: string; cert: string }> {
  return generateCACertificate({ subject: { commonName: host } });
}

beforeAll(async () => {
  ca = await generateCACertificate({ subject: { commonName: "egress test" } });
  const [own, other] = await Promise.all(
    ["upstream.test", "someone-else.test"].map(certificateFor),
  );
  const plain = createHttpServer(answer);
  const good = createHttpsServer({ ...own }, answer);
  const wrong = createHttpsServer({ ...other }, answer);
  for (const server of [plain, good, wrong]) {
    server.on("connection", () => {
      seen.connections += 1;
    });
    closers.push(() => {
      server.closeAllConnections();
      server.close();
    });
  }
  plainPort = await listen(plain);
  tlsPort = await listen(good);
  wrongPort = await listen(wrong);
  allow = [
    `upstream.test:${plainPort}`,
    `upstream.test:${tlsPort}`,
    `wrong-cert.test:${wrongPort}`,
    `private.test:${plainPort}`,
    `private.test:${tlsPort}`,
    `mixed.test:${plainPort}`,
    "unresolvable.test",
    "bare.test",
    "tls-only.test:443",
    "plain-only.test:80",
  ];
  dir = await mkdtemp(join(tmpdir(), "proxy-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  socketPath = join(dir, "proxy.sock");
  const proxy = await startEgressProxy({
    socketPath,
    ca,
    upstreamCas: [own, other].flatMap((c) => (c === undefined ? [] : [c.cert])),
    credentialKey: KEY,
    audit,
    admit,
    secrets: async (_subject, names) => {
      secrets.asked += 1;
      return (
        secrets.values && new Map([...secrets.values].filter(([name]) => names.includes(name)))
      );
    },
    gate: { connections: 40, connectionsPerCredential: 8, unauthenticatedMs: 400 },
    tunnel: {
      limits: {
        ...everyLimits({ responseBytes: RESPONSE_CAP, connectionMs: CONNECTION_MS }),
        populate: { responseBytes: 4 * RESPONSE_CAP, connectionMs: CONNECTION_MS },
      },
      dnsTimeoutMs: 300,
      connectTimeoutMs: 300,
      resolve: async (host) => {
        resolved.push(host);
        return ADDRESSES[host] ?? [];
      },
      isBlocked: (address) => address !== PUBLIC,
    },
  });
  closers.push(() => proxy.close());
});

afterAll(async () => {
  for (const close of closers.reverse()) await close();
});

beforeEach(() => {
  seen.requests.length = 0;
  seen.bodies.length = 0;
  seen.connections = 0;
  rows.length = 0;
  resolved.length = 0;
  Object.assign(auditGate, { failBegin: false, failRefused: false, failComplete: false });
  Object.assign(waits, { begin: null, admit: null });
  admission.fails = false;
  Object.assign(secrets, { bound: [], values: new Map(), asked: 0 });
});

interface Answer {
  status: number;
  reason: string | undefined;
  body: string;
  headers: IncomingMessage["headers"];
}

/** An absolute-URL request to the proxy, as `ctx.http` sends one. */
function send(
  url: string,
  options: {
    auth?: string | null;
    method?: string;
    headers?: Record<string, string>;
    body?: Buffer;
    agent?: import("node:http").Agent;
  } = {},
): Promise<Answer> {
  const auth = options.auth === undefined ? AUTH : options.auth;
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: url,
        method: options.method ?? "GET",
        ...(options.agent && { agent: options.agent }),
        headers: {
          host: new URL(url).host,
          ...(auth !== null && { "proxy-authorization": auth }),
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (c: Buffer) => chunks.push(c));
        response.on("error", reject);
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            reason: response.headers["x-cogmo-egress"]?.toString(),
            body: Buffer.concat(chunks).toString(),
            headers: response.headers,
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(options.body);
  });
}

/** Writes `bytes` on a fresh connection and returns everything read until it ends. */
function raw(
  bytes: string | Buffer,
  at = socketPath,
): Promise<{ text: string; error: string | null }> {
  return new Promise((resolve) => {
    const socket = connect(at, () => socket.write(bytes));
    const chunks: Buffer[] = [];
    let error: string | null = null;
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("error", (e: NodeJS.ErrnoException) => {
      error = e.code ?? "error";
    });
    socket.on("close", () => resolve({ text: Buffer.concat(chunks).toString("latin1"), error }));
  });
}

/** A `CONNECT`: the socket once the proxy accepts, else its refusal. */
function tunnelTo(
  authority: string,
  auth: ReadonlyArray<string> = [AUTH],
): Promise<{ kind: "open"; socket: Socket } | { kind: "refused"; head: string }> {
  return new Promise((resolve) => {
    const lines = auth.map((a) => `proxy-authorization: ${a}\r\n`).join("");
    const socket = connect(socketPath, () =>
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nhost: ${authority}\r\n${lines}\r\n`),
    );
    socket.on("error", () => undefined);
    socket.once("data", (c: Buffer) => {
      const head = c.toString("latin1");
      resolve(
        head.startsWith("HTTP/1.1 200") ? { kind: "open", socket } : { kind: "refused", head },
      );
    });
  });
}

async function openTunnel(authority: string): Promise<Socket> {
  const tunnel = await tunnelTo(authority);
  if (tunnel.kind === "refused") throw new Error(tunnel.head);
  return tunnel.socket;
}

function tlsOver(socket: Socket, servername: string): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const tls = connectTls({ socket, servername, ca: ca.cert }, () => resolve(tls));
    tls.on("error", reject);
  });
}

function exchange(socket: Socket, text: string): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.write(text);
  });
}

/** What ends a chunked body. */
const LAST_CHUNK = "\r\n0\r\n\r\n";

const settled = (predicate: () => unknown) => vi.waitFor(predicate, { timeout: 2_000 });

describe("forwarding", () => {
  it("forwards plain http to an allowed host, without the credential", async () => {
    const got = await send(`http://upstream.test:${plainPort}/a?token=q`);

    expect(got).toMatchObject({ status: 200, body: "hello", reason: undefined });
    expect(seen.requests[0]?.url).toBe("/a?token=q");
    expect(seen.requests[0]?.headers["proxy-authorization"]).toBeUndefined();
    await settled(() =>
      expect(rows).toEqual([
        {
          id: "row-0",
          origin: `http://upstream.test:${plainPort}`,
          path: "/a",
          completion: { kind: "forwarded", status: 200, responseBytes: expect.any(Number) },
        },
      ]),
    );
  });

  it("connects to the host it checked, whatever its spelling", async () => {
    const got = await send(`http://UPSTREAM.test.:${plainPort}/`);

    expect(got.status).toBe(200);
    expect(resolved).toEqual(["upstream.test"]);
  });

  it("sends an https url over TLS, validated against its hostname", async () => {
    const got = await send(`https://upstream.test:${tlsPort}/`);

    expect(got).toMatchObject({ status: 200, body: "hello" });
    expect(expectDefined(seen.requests[0], "the request").socket).toMatchObject({
      servername: "upstream.test",
    });
  });

  it("intercepts a tunnel with a leaf for its host under the cogmo ca", async () => {
    const tls = await tlsOver(await openTunnel(`upstream.test:${tlsPort}`), "upstream.test");
    const leaf: PeerCertificate = tls.getPeerCertificate();
    const got = await exchange(tls, `GET /t HTTP/1.1\r\nhost: upstream.test:${tlsPort}\r\n\r\n`);

    expect(leaf.subjectaltname).toBe("DNS:upstream.test");
    expect(got).toContain("hello");
  });

  it("closes a forwarded response's connection, whatever its upstream says", async () => {
    const got = await send(`http://upstream.test:${plainPort}/forged`);

    expect(got.headers.connection).toBe("close");
    expect(got.headers["keep-alive"]).toBeUndefined();
  });

  it.each([
    ["/whole", "chunked"],
    ["/gzip-coded", "gzip, chunked"],
    ["/x-chunked", "x-chunked, chunked"],
  ])("marks the end of %s, a body its upstream ends by closing", async (path, coding) => {
    const got = await send(`http://upstream.test:${plainPort}${path}`);

    expect(got).toMatchObject({ status: 200, body: "all of it" });
    expect(got.headers["transfer-encoding"]).toBe(coding);
  });

  it("chunks no answer without a body, and none to a client that cannot read it", async () => {
    const url = `http://upstream.test:${plainPort}`;
    const old = await raw(
      `GET ${url}/whole HTTP/1.0\r\nhost: upstream.test:${plainPort}\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
    );

    expect((await send(`${url}/whole`, { method: "HEAD" })).headers).not.toHaveProperty(
      "transfer-encoding",
    );
    for (const path of ["/empty", "/unmodified"]) {
      expect((await send(`${url}${path}`)).headers).not.toHaveProperty("transfer-encoding");
    }
    expect(old.text).toMatch(/\r\n\r\nall of it$/);
    expect(old.text).not.toMatch(/transfer-encoding/i);
  });

  it("opens one upstream connection per request", async () => {
    const { Agent } = await import("node:http");
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    await send(`http://upstream.test:${plainPort}/1`, { agent });
    await send(`http://upstream.test:${plainPort}/2`, { agent });
    agent.destroy();

    expect(seen.connections).toBe(2);
  });

  it("returns a redirect instead of following it", async () => {
    const got = await send(`http://upstream.test:${plainPort}/redirect`);

    expect(got.status).toBe(302);
    expect(got.headers.location).toBe("http://private.test/");
    expect(resolved).toEqual(["upstream.test"]);
  });

  it.each(["http", "https"])("drops a reason header an %s upstream forged", async (scheme) => {
    const port = scheme === "http" ? plainPort : tlsPort;
    const got = await send(`${scheme}://upstream.test:${port}/forged`);

    expect(got).toMatchObject({ status: 200, reason: undefined, body: "real" });
    expect(got.headers["x-real"]).toBe("kept");
    await settled(() => expect(rows[0]?.completion?.kind).toBe("forwarded"));
  });

  it("keeps the ends of concurrent requests to one host apart", async () => {
    const paths = ["/", "/cut", "/stream", "/unavailable", "/", "/cut", "/stream"];
    await Promise.allSettled(paths.map((path) => send(`http://upstream.test:${plainPort}${path}`)));

    await settled(() => {
      const ends = rows.map(({ path, completion }) => [
        path,
        completion !== undefined && "reason" in completion ? completion.reason : completion?.kind,
      ]);
      expect(ends).toHaveLength(paths.length);
      const expected: Record<string, string> = {
        "/": "forwarded",
        "/unavailable": "forwarded",
        "/cut": "upstream_error",
        "/stream": "too_large",
      };
      for (const [path, end] of ends) expect(end).toBe(expected[path ?? ""]);
    });
  });

  it("answers a shadow run's write without sending it", async () => {
    const auth = proxyAuthorization(mintEgressCredential(KEY, { class: "run", runId: SHADOW }));
    const got = await send(`http://upstream.test:${plainPort}/`, {
      auth,
      method: "POST",
      body: Buffer.from("x"),
    });

    expect(got).toMatchObject({ status: 202, reason: "shadowed", body: '{"shadowed":true}' });
    expect(seen.requests).toEqual([]);
    expect(rows).toEqual([expect.objectContaining({ path: "shadowed" })]);
  });

  it("answers a register's read of an allowed host without resolving or sending it", async () => {
    const plain = await send(`http://upstream.test:${plainPort}/`, { auth: VERIFY_CODE });
    const tunnel = await tunnelTo(`upstream.test:${tlsPort}`, [VERIFY_CODE]);
    if (tunnel.kind === "refused") throw new Error(tunnel.head);
    const tls = await tlsOver(tunnel.socket, "upstream.test");
    const inside = await exchange(
      tls,
      `GET / HTTP/1.1\r\nhost: upstream.test:${tlsPort}\r\nconnection: close\r\n\r\n`,
    );

    expect(plain).toMatchObject({ status: 202, reason: "shadowed", body: '{"shadowed":true}' });
    expect(inside).toContain("HTTP/1.1 202");
    expect(resolved).toEqual([]);
    expect(seen.connections).toBe(0);
    expect(rows.map(({ path }) => path)).toEqual(["shadowed", "shadowed"]);
  });

  it("refuses a register's request to a host its manifest leaves out", async () => {
    const plain = await send("http://elsewhere.test/", { auth: VERIFY_CODE });

    expect(plain).toMatchObject({ status: 403, reason: "host_not_allowed" });
    expect(await tunnelTo("elsewhere.test:443", [VERIFY_CODE])).toMatchObject({
      kind: "refused",
      head: expect.stringContaining("host_not_allowed"),
    });
    expect(resolved).toEqual([]);
  });

  it("delivers a body of exactly the cap", async () => {
    const got = await send(`http://upstream.test:${plainPort}/`, {
      method: "POST",
      body: Buffer.alloc(EGRESS_REQUEST_CAP_BYTES, "b"),
    });

    expect(got.status).toBe(200);
  });
});

describe("a bound secret", () => {
  const PLACEHOLDER = secretPlaceholder(KEY, RUN, "key");
  const bind = (place: Record<string, string>, value?: string) => {
    const destination = `https://upstream.test:${tlsPort}/*`;
    secrets.bound = [
      { name: "key", binding: PlacedBindingSchema.parse({ destination, ...place }) },
    ];
    if (value !== undefined) secrets.values = new Map([["key", value]]);
  };
  const at = (path: string) => `https://upstream.test:${tlsPort}${path}`;
  const HEADER = { location: "header", header: "Authorization: Bearer {{value}}" } as const;
  const bearer = { authorization: `Bearer ${PLACEHOLDER}` };

  it("is sent as its value in its header, and the audit names it", async () => {
    bind(HEADER, "s3cret");

    expect((await send(at("/a"), { headers: bearer })).status).toBe(200);

    expect(seen.requests[0]?.headers.authorization).toBe("Bearer s3cret");
    expect(rows).toMatchObject([{ path: "/a", bindings: [{ name: "key", use: "substituted" }] }]);
  });

  it("is sent as its value in its header through a tunnel", async () => {
    bind(HEADER, "s3cret");
    const tls = await tlsOver(await openTunnel(`upstream.test:${tlsPort}`), "upstream.test");

    await exchange(
      tls,
      `GET /a HTTP/1.1\r\nHost: upstream.test:${tlsPort}\r\nAuthorization: Bearer ${PLACEHOLDER}\r\n\r\n`,
    );

    expect(seen.requests[0]?.headers.authorization).toBe("Bearer s3cret");
  });

  it.each([
    ["query", { location: "query", query: "k" }, `/a?b=%2f&k=${PLACEHOLDER}`, "/a?b=%2f&k=1:x%26y"],
    [
      "path",
      { location: "path", path: "/bot{{value}}/*" },
      `/bot${PLACEHOLDER}/a`,
      "/bot1:x%26y/a",
    ],
  ] as const)("is sent as its value in its %s", async (_name, place, path, sent) => {
    bind(place, "1:x&y");

    expect((await send(at(path))).status).toBe(200);

    expect(seen.requests[0]?.url).toBe(sent);
    expect(JSON.stringify(rows)).not.toContain("x&y");
    expect(rows[0]?.path).not.toContain(PLACEHOLDER);
  });

  it("goes nowhere else but as its placeholder, and the audit says so", async () => {
    bind(HEADER, "s3cret");

    await send(at("/a"), { method: "POST", body: Buffer.from(PLACEHOLDER) });
    await send(`http://upstream.test:${plainPort}/a`, { headers: bearer });

    expect(seen.bodies[0]).toBe(PLACEHOLDER);
    expect(seen.requests[1]?.headers.authorization).toBe(`Bearer ${PLACEHOLDER}`);
    expect(secrets.asked).toBe(0);
    expect(rows.map(({ bindings }) => bindings)).toEqual([
      [{ name: "key", use: "misuse" }],
      [{ name: "key", use: "misuse" }],
    ]);
  });

  it("is withheld when another of the request's secrets has no value", async () => {
    bind(HEADER, "s3cret");
    const query = { location: "query", query: "k" } as const;
    const destination = `https://upstream.test:${tlsPort}`;
    secrets.bound.push({ name: "unset", binding: { destination, ...query } });

    const url = at(`/a?k=${secretPlaceholder(KEY, RUN, "unset")}`);
    expect(await send(url, { headers: bearer })).toMatchObject({
      reason: "credential_unavailable",
    });

    expect(rows).toMatchObject([
      {
        bindings: [
          { name: "unset", use: "unavailable" },
          { name: "key", use: "withheld" },
        ],
      },
    ]);
  });

  it("goes nowhere once its run is over", async () => {
    bind(HEADER);
    secrets.values = null;

    expect(await send(at("/a"), { headers: bearer })).toMatchObject({
      status: 407,
      reason: "credential_revoked",
    });

    expect(seen.connections).toBe(0);
    expect(rows).toMatchObject([
      { refused: "credential_revoked", bindings: [{ name: "key", use: "withheld" }] },
    ]);
  });

  it.each([
    ["has none", undefined],
    ["has one its place cannot hold", "a\r\nX-Injected: b"],
  ])("sends nothing where the secret %s", async (_name, value) => {
    bind(HEADER, value);

    expect(await send(at("/a"), { headers: bearer })).toMatchObject({
      status: 502,
      reason: "credential_unavailable",
    });

    expect(seen.connections).toBe(0);
    expect(rows).toMatchObject([
      { refused: "credential_unavailable", bindings: [{ name: "key", use: "unavailable" }] },
    ]);
  });
});

describe("the credential", () => {
  const two = `Basic ${Buffer.from(
    `metadata:${Buffer.from(JSON.stringify({ tags: [CREDENTIAL, CREDENTIAL] })).toString("base64url")}`,
  ).toString("base64")}`;

  it.each([
    ["no credential", null],
    ["a forged mac", proxyAuthorization(`run.${RUN}.${"A".repeat(43)}`)],
    ["another run's mac", proxyAuthorization(`run.${ENDED}.${CREDENTIAL.split(".")[2]}`)],
    ["two tags", two],
    ["an unknown class", proxyAuthorization(`populate.${RUN}.${CREDENTIAL.split(".")[2]}`)],
  ])("refuses a plain request with %s", async (_name, auth) => {
    const got = await send(`http://upstream.test:${plainPort}/`, { auth });

    expect(got).toMatchObject({ status: 407, reason: "credential_missing" });
    expect(resolved).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("refuses two credential headers, on a request and on a tunnel", async () => {
    const line = `proxy-authorization: ${AUTH}\r\n`;
    const plain = await raw(
      `GET http://upstream.test:${plainPort}/ HTTP/1.1\r\nhost: upstream.test\r\n${line}${line}\r\n`,
    );
    const tunnel = await tunnelTo(`upstream.test:${tlsPort}`, [AUTH, AUTH]);

    expect(plain.text).toContain("407");
    expect(tunnel).toMatchObject({ kind: "refused", head: expect.stringContaining("407") });
    expect(resolved).toEqual([]);
  });

  it("refuses a credential repeated inside a tunnel, so no upstream is sent it", async () => {
    const tls = await tlsOver(await openTunnel(`upstream.test:${tlsPort}`), "upstream.test");
    const got = await exchange(
      tls,
      `GET / HTTP/1.1\r\nhost: upstream.test:${tlsPort}\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
    );

    expect(got).toContain("x-cogmo-egress: credential_missing");
    expect(seen.requests).toEqual([]);
  });

  it("refuses a run that is no longer in flight, and records it", async () => {
    const auth = proxyAuthorization(mintEgressCredential(KEY, { class: "run", runId: ENDED }));
    const got = await send(`http://upstream.test:${plainPort}/`, { auth });

    expect(got).toMatchObject({ status: 407, reason: "credential_revoked" });
    expect(rows).toEqual([expect.objectContaining({ refused: "credential_revoked" })]);
  });

  it("refuses a tunnel without one before any TLS", async () => {
    const tunnel = await tunnelTo(`upstream.test:${tlsPort}`, []);

    expect(tunnel).toMatchObject({
      kind: "refused",
      head: expect.stringContaining("x-cogmo-egress: credential_missing"),
    });
  });

  it("refuses an upload without one before its body is read", async () => {
    const got = await raw(
      "POST http://upstream.test/ HTTP/1.1\r\nhost: upstream.test\r\ncontent-length: 4000000\r\n\r\n",
    );

    expect(got.text).toContain("407");
  });
});

describe("the destination", () => {
  it("denies a host off the allowlist without resolving it", async () => {
    const got = await send("http://elsewhere.test/secret?token=x");

    expect(got).toMatchObject({ status: 403, reason: "host_not_allowed" });
    expect(resolved).toEqual([]);
    expect(rows).toEqual([
      {
        id: "row-0",
        origin: "http://elsewhere.test",
        path: "/secret",
        refused: "host_not_allowed",
      },
    ]);
  });

  it("denies a tunnel to a host off the allowlist, so no leaf is minted for it", async () => {
    const tunnel = await tunnelTo("elsewhere.test:443");

    expect(tunnel).toMatchObject({ kind: "refused", head: expect.stringContaining("403") });
    expect(rows).toEqual([expect.objectContaining({ refused: "host_not_allowed" })]);
  });

  it("denies a tunnel to a port no entry admits, before any handshake", async () => {
    for (const authority of [`bare.test:22`, `bare.test:${tlsPort}`, "upstream.test:443"]) {
      expect(await tunnelTo(authority)).toMatchObject({
        kind: "refused",
        head: expect.stringContaining("x-cogmo-egress: host_not_allowed"),
      });
      expect(rows.pop()).toMatchObject({ origin: authority, refused: "host_not_allowed" });
    }
    expect(resolved).toEqual([]);
  });

  it("opens a tunnel to a host listed without a port on 443 and 80", async () => {
    for (const authority of ["bare.test:443", "bare.test:80", "bare.test"]) {
      (await openTunnel(authority)).destroy();
    }
    expect(rows).toEqual([]);
  });

  it("reads a tunnel without a port as one to 443", async () => {
    (await openTunnel("tls-only.test")).destroy();

    expect(await tunnelTo("plain-only.test")).toMatchObject({
      kind: "refused",
      head: expect.stringContaining("x-cogmo-egress: host_not_allowed"),
    });
  });

  it("denies a tunnel whose target does not parse", async () => {
    for (const authority of ["bare.test:0", "bare.test:99999", "user@bare.test:443"]) {
      expect(await tunnelTo(authority)).toMatchObject({
        kind: "refused",
        head: expect.stringContaining("x-cogmo-egress: host_not_allowed"),
      });
    }
    expect(resolved).toEqual([]);
  });

  it("forwards an absolute url inside a tunnel to the admitted destination it names", async () => {
    const tls = await tlsOver(await openTunnel("bare.test:443"), "bare.test");
    const got = await exchange(
      tls,
      `GET http://upstream.test:${plainPort}/ HTTP/1.1\r\nhost: upstream.test:${plainPort}\r\n\r\n`,
    );

    expect(got).toContain("HTTP/1.1 200");
    expect(resolved).toEqual(["upstream.test"]);
  });

  it("denies a plain request to a port no entry admits, without resolving it", async () => {
    for (const url of [`http://bare.test:${plainPort}/`, "http://upstream.test/"]) {
      expect(await send(url)).toMatchObject({ status: 403, reason: "host_not_allowed" });
    }
    expect(resolved).toEqual([]);
    expect(seen.connections).toBe(0);
  });

  it("denies an absolute url to another port inside an admitted tunnel", async () => {
    const tls = await tlsOver(await openTunnel("bare.test:443"), "bare.test");
    const got = await exchange(
      tls,
      `GET http://bare.test:${plainPort}/ HTTP/1.1\r\nhost: bare.test:${plainPort}\r\n\r\n`,
    );

    expect(got).toContain("x-cogmo-egress: host_not_allowed");
    expect(seen.connections).toBe(0);
  });

  it("denies a Host that names another port than the one connected to", async () => {
    const got = await send(`http://upstream.test:${plainPort}/`, {
      headers: { host: `upstream.test:${tlsPort}` },
    });
    const tls = await tlsOver(await openTunnel(`upstream.test:${tlsPort}`), "upstream.test");
    const tunnelled = await exchange(tls, "GET / HTTP/1.1\r\nhost: upstream.test\r\n\r\n");

    expect(got).toMatchObject({ status: 403, reason: "host_not_allowed" });
    expect(tunnelled).toContain("x-cogmo-egress: host_not_allowed");
    expect(seen.requests).toEqual([]);
  });

  it.each(["private.test", "mixed.test"])("refuses %s, which resolves inward", async (host) => {
    const got = await send(`http://${host}:${plainPort}/`);

    expect(got).toMatchObject({ status: 403, reason: "blocked_address" });
    expect(seen.connections).toBe(0);
    await settled(() =>
      expect(rows[0]?.completion).toMatchObject({ kind: "denied", reason: "blocked_address" }),
    );
  });

  it("refuses an inward address over https with the reason intact", async () => {
    const got = await send(`https://private.test:${tlsPort}/`);

    expect(got).toMatchObject({ status: 403, reason: "blocked_address" });
  });

  it("denies an allowed url whose Host names another tenant", async () => {
    const got = await send(`http://upstream.test:${plainPort}/`, {
      headers: { host: "other-tenant.test" },
    });

    expect(got).toMatchObject({ status: 403, reason: "host_not_allowed" });
    expect(seen.requests).toEqual([]);
  });

  it("denies a request in a tunnel whose Host names another tenant", async () => {
    const tls = await tlsOver(await openTunnel(`upstream.test:${tlsPort}`), "upstream.test");
    const got = await exchange(tls, "GET / HTTP/1.1\r\nhost: other-tenant.test\r\n\r\n");

    expect(got).toContain("x-cogmo-egress: host_not_allowed");
    expect(seen.requests).toEqual([]);
  });

  it("denies an absolute url off the allowlist inside a tunnel", async () => {
    const tls = await tlsOver(await openTunnel(`upstream.test:${tlsPort}`), "upstream.test");
    const got = await exchange(
      tls,
      "GET http://elsewhere.test/ HTTP/1.1\r\nhost: elsewhere.test\r\n\r\n",
    );

    expect(got).toContain("x-cogmo-egress: host_not_allowed");
  });

  it("denies a tunnel to an ip literal, whatever Host names", async () => {
    const got = await raw(
      `CONNECT 127.0.0.1:${tlsPort} HTTP/1.1\r\nhost: upstream.test\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
    );

    expect(got.text).toContain("x-cogmo-egress: host_not_allowed");
    expect(seen.connections).toBe(0);
  });

  it("refuses an upstream whose certificate is another host's", async () => {
    const got = await send(`https://wrong-cert.test:${wrongPort}/`);

    expect(got).toMatchObject({ status: 502, reason: "upstream_error", body: "" });
    expect(seen.requests).toEqual([]);
    await settled(() => expect(rows[0]?.completion?.kind).toBe("failed"));
  });

  it("passes an upstream's own 502 through as its response", async () => {
    const got = await send(`http://upstream.test:${plainPort}/unavailable`);

    expect(got).toMatchObject({ status: 502, reason: undefined, body: "theirs" });
    await settled(() => expect(rows[0]?.completion?.kind).toBe("forwarded"));
  });

  it("answers a host that does not resolve with upstream_error", async () => {
    const got = await send("http://unresolvable.test/");

    expect(got).toMatchObject({ status: 502, reason: "upstream_error" });
  });
});

describe("limits", () => {
  it("refuses a body over the cap", async () => {
    const got = await send(`http://upstream.test:${plainPort}/`, {
      method: "POST",
      body: Buffer.alloc(EGRESS_REQUEST_CAP_BYTES + 1, "b"),
    });

    expect(got).toMatchObject({ status: 413, reason: "too_large" });
    expect(seen.requests).toEqual([]);
  });

  it("refuses a chunked body over the cap", async () => {
    const got = await send(`http://upstream.test:${plainPort}/`, {
      method: "POST",
      headers: { "transfer-encoding": "chunked" },
      body: Buffer.alloc(EGRESS_REQUEST_CAP_BYTES + 1, "b"),
    });

    expect(got).toMatchObject({ status: 413, reason: "too_large" });
    expect(seen.requests).toEqual([]);
  });

  it("refuses a body over the cap whose length follows thousands of headers", async () => {
    const filler = Array.from({ length: 2_500 }, () => "a:\r\n").join("");
    const head = `POST http://upstream.test:${plainPort}/ HTTP/1.1\r\nhost: upstream.test:${plainPort}\r\nproxy-authorization: ${AUTH}\r\n${filler}content-length: ${EGRESS_REQUEST_CAP_BYTES + 1}\r\n\r\n`;
    const got = await raw(
      Buffer.concat([Buffer.from(head), Buffer.alloc(EGRESS_REQUEST_CAP_BYTES + 1, "b")]),
    );

    expect(got.text).toContain("x-cogmo-egress: too_large");
    expect(seen.requests).toEqual([]);
  });

  it("breaks off a close-delimited response that passes the cap", async () => {
    await expect(send(`http://upstream.test:${plainPort}/stream`)).rejects.toThrow("aborted");

    await settled(() =>
      expect(rows[0]?.completion).toMatchObject({ kind: "failed", reason: "too_large" }),
    );
  });

  it("holds each response to what its credential's admission allows", async () => {
    const url = `http://upstream.test:${plainPort}/large`;
    const populate = mintEgressCredential(KEY, { class: "populate", runId: RUN });

    await expect(send(url)).rejects.toThrow("aborted");
    const installed = await send(url, { auth: proxyAuthorization(populate) });

    expect(installed.body).toHaveLength(2 * RESPONSE_CAP);
  });

  it("breaks one off inside a tunnel too, short of its last chunk", async () => {
    const tls = await tlsOver(await openTunnel(`upstream.test:${tlsPort}`), "upstream.test");
    const got = await exchange(
      tls,
      `GET /stream HTTP/1.1\r\nhost: upstream.test:${tlsPort}\r\n\r\n`,
    );

    expect(got).toMatch(/^HTTP\/1\.1 200 [\s\S]*Transfer-Encoding: chunked\r\n/);
    expect(got).not.toContain(LAST_CHUNK);
  });

  it("ends a connection at its time limit", async () => {
    await send(`http://upstream.test:${plainPort}/hang`).catch(() => undefined);

    await settled(() =>
      expect(rows[0]?.completion).toMatchObject({ kind: "failed", reason: "timeout" }),
    );
  });

  it("breaks off a response its upstream cut short, as the upstream's failure", async () => {
    await expect(send(`http://upstream.test:${plainPort}/cut`)).rejects.toThrow();

    await settled(() =>
      expect(rows[0]?.completion).toMatchObject({
        kind: "failed",
        reason: "upstream_error",
        status: 200,
      }),
    );
  });

  it("records a client that leaves as client_aborted, and drops the upstream", async () => {
    const socket = connect(socketPath, () =>
      socket.write(
        `GET http://upstream.test:${plainPort}/hang HTTP/1.1\r\nhost: upstream.test:${plainPort}\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
      ),
    );
    await settled(() => expect(seen.requests).toHaveLength(1));
    socket.destroy();

    await settled(() => {
      expect(rows[0]?.completion).toMatchObject({ kind: "failed", reason: "client_aborted" });
      expect(seen.requests[0]?.socket.destroyed).toBe(true);
    });
  });

  it("caps the connections one credential holds", async () => {
    const held = await Promise.all(
      Array.from({ length: 8 }, () => openTunnel(`upstream.test:${tlsPort}`)),
    );
    const ninth = await tunnelTo(`upstream.test:${tlsPort}`);
    for (const socket of held) socket.destroy();

    expect(ninth).toMatchObject({
      kind: "refused",
      head: expect.stringContaining("x-cogmo-egress: over_limit"),
    });
  });

  it("holds no share for a client that left before it was admitted", async () => {
    const admitted = Promise.withResolvers<void>();
    waits.admit = admitted.promise;
    const left = Array.from({ length: 8 }, () => {
      const socket = connect(socketPath, () =>
        socket.write(
          `CONNECT upstream.test:${tlsPort} HTTP/1.1\r\nhost: x\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
        ),
      );
      setTimeout(() => socket.destroy(), 50);
      return once(socket, "close");
    });
    await Promise.all(left);
    await new Promise((done) => setTimeout(done, 50));
    admitted.resolve();
    waits.admit = null;

    const next = await openTunnel(`upstream.test:${tlsPort}`);
    next.destroy();
  });

  it("completes the row of a client that leaves while it is written", async () => {
    const written = Promise.withResolvers<void>();
    waits.begin = written.promise;
    const socket = connect(socketPath, () =>
      socket.write(
        `GET http://upstream.test:${plainPort}/ HTTP/1.1\r\nhost: upstream.test:${plainPort}\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
      ),
    );
    await settled(() => expect(rows).toHaveLength(1));
    socket.destroy();
    await new Promise((done) => setTimeout(done, 50));
    written.resolve();

    await settled(() =>
      expect(rows[0]?.completion).toMatchObject({ kind: "failed", reason: "client_aborted" }),
    );
    expect(seen.requests).toEqual([]);
  });

  it("caps the connections of every client together, and drops an idle one", async () => {
    const idle = Array.from({ length: 40 }, () => connect(socketPath));
    for (const socket of idle) socket.on("error", () => undefined);
    await Promise.all(idle.map((socket) => once(socket, "connect")));
    const over = await raw("GET http://upstream.test/ HTTP/1.1\r\n\r\n");

    expect(over.text).toBe("");
    await Promise.all(idle.map((socket) => (socket.destroyed ? null : once(socket, "close"))));
  });
});

describe("protocols", () => {
  it("drops TLS outside a tunnel, before its handshake", async () => {
    await expect(tlsOver(connect(socketPath), "upstream.test")).rejects.toThrow();
  });

  it("drops cleartext http/2", async () => {
    const got = await raw("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n\0\0\0\x04\0\0\0\0\0");

    expect(got.text).toBe("");
  });

  const upgrade = (auth: string) =>
    raw(
      `GET http://upstream.test:${plainPort}/ws HTTP/1.1\r\nhost: upstream.test\r\n${auth}connection: upgrade\r\nupgrade: websocket\r\n\r\n`,
    );

  it("refuses a websocket upgrade, and records it", async () => {
    const got = await upgrade(`proxy-authorization: ${AUTH}\r\n`);

    expect(got.text).toMatch(/^HTTP\/1\.1 403 [\s\S]*x-cogmo-egress: not_http/);
    expect(seen.requests).toEqual([]);
    expect(rows).toEqual([expect.objectContaining({ refused: "not_http", path: "/ws" })]);
  });

  it("refuses an upgrade without a credential as any request without one", async () => {
    expect((await upgrade("")).text).toContain("x-cogmo-egress: credential_missing");
    expect(rows).toEqual([]);
  });

  it("refuses an upgrade inside a tunnel for the tunnel's run", async () => {
    const tls = await tlsOver(await openTunnel(`upstream.test:${tlsPort}`), "upstream.test");
    const got = await exchange(
      tls,
      `GET /ws HTTP/1.1\r\nhost: upstream.test:${tlsPort}\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n`,
    );

    expect(got).toContain("x-cogmo-egress: not_http");
    expect(rows).toEqual([
      expect.objectContaining({
        refused: "not_http",
        origin: `https://upstream.test:${tlsPort}`,
        path: "/ws",
      }),
    ]);
  });

  it.each([
    ["request", (host: string) => `GET http://${host}/ HTTP/1.1\r\nhost: ${host}\r\n\r\n`],
    ["tunnel", (host: string) => `CONNECT ${host} HTTP/1.1\r\nhost: ${host}\r\n\r\n`],
    ["malformed line", () => "nonsense\r\n\r\n"],
  ])("breaks off a response under way when a second %s arrives", async (_name, second) => {
    const host = `upstream.test:${plainPort}`;
    const socket = connect(socketPath, () =>
      socket.write(
        `GET http://${host}/drip HTTP/1.1\r\nhost: ${host}\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
      ),
    );
    let text = "";
    socket.on("error", () => undefined);
    socket.on("data", (c: Buffer) => {
      if (text === "") socket.write(second(host));
      text += c.toString("latin1");
    });
    await new Promise((done) => socket.once("close", done));

    expect(text.match(/HTTP\/1\.1/g)).toHaveLength(1);
    expect(text).toContain("some");
    expect(text).not.toContain(LAST_CHUNK);
  });

  it("drops a connection that pipelines, so no reply lands inside another", async () => {
    const head = `host: upstream.test:${plainPort}\r\n`;
    const first = `GET http://upstream.test:${plainPort}/hang HTTP/1.1\r\n${head}proxy-authorization: ${AUTH}\r\n\r\n`;
    for (const second of [
      `GET http://upstream.test:${plainPort}/ HTTP/1.1\r\n${head}\r\n`,
      `CONNECT upstream.test:${tlsPort} HTTP/1.1\r\n${head}\r\n`,
      `GET http://upstream.test:${plainPort}/ HTTP/1.1\r\n${head}connection: upgrade\r\nupgrade: websocket\r\n\r\n`,
    ]) {
      expect((await raw(first + second)).text).toBe("");
    }
  });

  it("drops a tunnel inside a tunnel", async () => {
    const tls = await tlsOver(await openTunnel(`upstream.test:${tlsPort}`), "upstream.test");
    const got = await exchange(
      tls,
      `CONNECT upstream.test:${tlsPort} HTTP/1.1\r\nhost: x\r\nproxy-authorization: ${AUTH}\r\n\r\n`,
    );

    expect(got).toBe("");
  });

  it("refuses a direct request, which names no destination of its own", async () => {
    const got = await raw("GET / HTTP/1.1\r\nhost: upstream.test\r\n\r\n");

    expect(got.text).toContain("407");
  });
});

describe("failing closed", () => {
  it("forwards nothing when the audit row cannot be written", async () => {
    auditGate.failBegin = true;
    const got = await send(`http://upstream.test:${plainPort}/`);

    expect(got).toMatchObject({ status: 503, reason: "unavailable" });
    expect(seen.requests).toEqual([]);
  });

  it("refuses requests and tunnels while admission cannot be decided", async () => {
    admission.fails = true;
    const got = await send(`http://upstream.test:${plainPort}/`);
    const tunnel = await tunnelTo(`upstream.test:${tlsPort}`);

    expect(got).toMatchObject({ status: 503, reason: "unavailable" });
    expect(tunnel).toMatchObject({ kind: "refused", head: expect.stringContaining("503") });
    expect(resolved).toEqual([]);
  });

  it("refuses all the same when a refusal cannot be recorded", async () => {
    auditGate.failRefused = true;
    const got = await send("http://elsewhere.test/");
    const tunnel = await tunnelTo("elsewhere.test:443");

    expect(got).toMatchObject({ status: 503, reason: "unavailable" });
    expect(tunnel).toMatchObject({ kind: "refused", head: expect.stringContaining("503") });
    expect(resolved).toEqual([]);
  });

  it("delivers a response whose row cannot be completed", async () => {
    auditGate.failComplete = true;

    expect(await send(`http://upstream.test:${plainPort}/`)).toMatchObject({ status: 200 });
  });

  /** A proxy that forwards nothing, on a socket of its own unless told where. */
  const another = (over: Partial<EgressProxyOptions> = {}) =>
    startEgressProxy({
      socketPath: join(dir, "other.sock"),
      ca,
      credentialKey: KEY,
      audit,
      admit,
      secrets: async (_subject, names) => {
        secrets.asked += 1;
        return (
          secrets.values && new Map([...secrets.values].filter(([name]) => names.includes(name)))
        );
      },
      gate: { connections: 4, connectionsPerCredential: 4, unauthenticatedMs: 400 },
      tunnel: {
        limits: everyLimits({ responseBytes: 1, connectionMs: 1 }),
        dnsTimeoutMs: 1,
        connectTimeoutMs: 1,
      },
      ...over,
    });

  it("listens on its socket, and leaves nothing on the network but the pin tunnel", async () => {
    const listen = vi.spyOn(Server.prototype, "listen");
    const other = await another();
    const addresses = listen.mock.contexts
      .filter((server) => server instanceof Server)
      .map((server) => server.address())
      .filter((address) => address !== null);
    listen.mockRestore();
    await other.close();

    expect(addresses).toHaveLength(2);
    expect(addresses).toContainEqual(expect.objectContaining({ address: "127.0.0.1" }));
    expect(addresses).toContainEqual(expect.stringContaining(join(dir, "other.sock")));
  });

  it("leaves nothing listening when it cannot start", async () => {
    const taken = join(dir, "taken.sock");
    await mkdir(taken);
    const listen = vi.spyOn(Server.prototype, "listen");
    await expect(another({ socketPath: taken })).rejects.toMatchObject({ code: "EISDIR" });
    const opened = listen.mock.contexts.filter((server) => server instanceof Server);
    listen.mockRestore();

    expect(opened.length).toBeGreaterThan(1);
    expect(opened.filter((server) => server.listening)).toEqual([]);
    await settled(async () =>
      expect((await readdir(dir)).filter((name) => name.startsWith("taken.sock."))).toEqual([]),
    );
  });

  it("refuses connections once closed", async () => {
    const other = await another();
    await other.close();

    expect(await other.ended).toEqual({ kind: "closed" });
    expect((await raw("GET / HTTP/1.1\r\n\r\n", join(dir, "other.sock"))).error).toBe(
      "ECONNREFUSED",
    );
  });
});
