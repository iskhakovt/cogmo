import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type RequestListener } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { generateCACertificate } from "mockttp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { everyLimits } from "../../test/egress-limits.js";
import { type CtxHttpAnswer, type CtxHttpRequest, MAX_HTTP_RESPONSE_BYTES } from "../ctx-http.js";
import type { BoundSecret } from "../secret-binding.js";
import type { EgressAudit } from "./audit.js";
import { mintEgressCredential } from "./credential.js";
import { listenOnSocket } from "./listen.js";
import type { EgressAdmission } from "./policy.js";
import { proxiedCtxHttp } from "./proxied-ctx-http.js";
import { EGRESS_REQUEST_CAP_BYTES, startEgressProxy } from "./proxy.js";
import { EGRESS_REASON_HEADER } from "./reasons.js";
import { secretPlaceholder } from "./secret-placement.js";

/** The client against the real proxy, with local upstreams behind it. */

const KEY = new Uint8Array(32).fill(7);
const RUN = "0190a5f0-0000-7000-8000-000000000001";
const CREDENTIAL = mintEgressCredential(KEY, { class: "run", runId: RUN });
const PLANTED = "planted-secret";

const world: { admission: EgressAdmission["kind"]; shadow: boolean; bound: BoundSecret[] } = {
  admission: "admitted",
  shadow: false,
  bound: [],
};
/** What reached the upstreams. */
const seen: Array<{ method: string; url: string; headers: Record<string, unknown>; body: string }> =
  [];
const recorded: string[] = [];
const closers: Array<() => unknown> = [];
let dir: string;
/** The proxy's. */
let socketPath: string;
let tlsPort: number;
let plainPort: number;

const audit: EgressAudit = {
  begin: async ({ target }) => {
    recorded.push(target.path);
    return "row";
  },
  complete: async () => undefined,
  refused: async ({ reason }) => {
    recorded.push(reason);
  },
  shadowed: async () => {
    recorded.push("shadowed");
  },
};

const HUGE = Buffer.alloc(MAX_HTTP_RESPONSE_BYTES + 1, "x");

const answer: RequestListener = (request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const { method = "", url = "", headers } = request;
    seen.push({ method, url, headers, body: Buffer.concat(chunks).toString() });
    const coded = (coding: string, body: Buffer) =>
      response.writeHead(200, { "content-encoding": coding }).end(body);
    const replies: Record<string, () => unknown> = {
      "/gzip": () => coded("gzip", gzipSync("hello")),
      "/deflate": () => coded("deflate", deflateSync("hello")),
      "/br": () => coded("br", brotliCompressSync("hello")),
      "/both": () => coded("gzip, br", brotliCompressSync(gzipSync("hello"))),
      "/unknown": () => coded("zz", Buffer.from("as it is")),
      "/half-known": () => coded("gzip, zz", Buffer.from("as it is")),
      "/not-gzip": () => coded("gzip", Buffer.from("not gzip")),
      "/bomb": () => coded("gzip", gzipSync(HUGE)),
      "/redirect": () => response.writeHead(302, { location: "http://elsewhere.test/" }).end(),
      "/502": () => response.writeHead(502).end("theirs"),
      "/cut": () => {
        response.writeHead(200, { "content-length": "100" });
        response.write("part", () => response.destroy());
      },
      "/hang": () => undefined,
      "/repeated": () => response.writeHead(200, { "set-cookie": ["a=1", "b=2"] }).end(),
    };
    const reply = replies[url.split("?")[0] ?? ""];
    if (reply) reply();
    else response.writeHead(200, { "x-kept": "yes" }).end("hello");
  });
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "ctx-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  socketPath = join(dir, "proxy.sock");
  const [ca, own] = await Promise.all(
    ["egress test", "upstream.test"].map((commonName) =>
      generateCACertificate({ subject: { commonName } }),
    ),
  );
  if (ca === undefined || own === undefined) throw new Error("no certificates");
  const listen = async (
    server: ReturnType<typeof createHttpServer> | ReturnType<typeof createHttpsServer>,
  ) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    closers.push(() => {
      server.closeAllConnections();
      server.close();
    });
    return (server.address() as AddressInfo).port;
  };
  plainPort = await listen(createHttpServer(answer));
  tlsPort = await listen(createHttpsServer({ key: own.key, cert: own.cert }, answer));
  const proxy = await startEgressProxy({
    socketPath,
    ca,
    upstreamCas: [own.cert],
    credentialKey: KEY,
    audit,
    admit: async (subject) =>
      world.admission === "admitted"
        ? {
            kind: "admitted",
            subject,
            allow: [
              `upstream.test:${plainPort}`,
              `upstream.test:${tlsPort}`,
              "private.test",
              "gone.test",
            ],
            limits: "run",
            shadow: world.shadow,
            bound: world.bound,
          }
        : { kind: "revoked", subject },
    secrets: async () => new Map(),
    gate: { connections: 20, connectionsPerCredential: 4, unauthenticatedMs: 2_000 },
    tunnel: {
      limits: everyLimits({ responseBytes: 6 * 1024 * 1024, connectionMs: 20_000 }),
      dnsTimeoutMs: 1_000,
      connectTimeoutMs: 1_000,
      resolve: async (host) =>
        ({ "upstream.test": ["127.0.0.1"], "private.test": ["10.0.0.5"] })[host] ?? [],
      isBlocked: (address) => address !== "127.0.0.1",
    },
  });
  closers.push(() => proxy.close());
});

afterAll(async () => {
  for (const close of closers.reverse()) await close();
});

beforeEach(() => {
  seen.length = 0;
  recorded.length = 0;
  Object.assign(world, { admission: "admitted", shadow: false, bound: [] });
});

function send(
  url: string,
  request: Partial<Omit<CtxHttpRequest, "url">> = {},
  through: { socketPath?: string; signal?: AbortSignal } = {},
): Promise<CtxHttpAnswer> {
  return proxiedCtxHttp({
    socketPath: through.socketPath ?? socketPath,
    credential: CREDENTIAL,
    signal: through.signal ?? new AbortController().signal,
  }).send({
    method: "GET",
    headers: {},
    body: null,
    timeoutMs: 10_000,
    ...request,
    url: new URL(url),
  });
}

const secure = (path: string) => `https://upstream.test:${tlsPort}${path}`;

async function refused(answering: Promise<CtxHttpAnswer>) {
  const { result, recorded: byProxy } = await answering;
  return { ...result._unsafeUnwrapErr(), byProxy };
}

describe("proxiedCtxHttp", () => {
  it("sends a request upstream under the scheme it names, without its credential", async () => {
    const { result, recorded: byProxy } = await send(secure("/v1/x?q=1#top"), {
      method: "POST",
      headers: { "X-Api-Key": "k", connection: "keep-alive", "content-length": "1" },
      body: "héllo",
    });

    expect(result._unsafeUnwrap()).toMatchObject({
      status: 200,
      headers: { "x-kept": "yes" },
      body: "hello",
    });
    expect(byProxy).toBe(true);
    expect(seen).toMatchObject([{ method: "POST", url: "/v1/x?q=1", body: "héllo" }]);
    expect(seen[0]?.headers).toMatchObject({
      host: `upstream.test:${tlsPort}`,
      "x-api-key": "k",
      "content-type": "text/plain;charset=UTF-8",
      "user-agent": "cogmo-skill",
    });
    expect(JSON.stringify(seen[0]?.headers)).not.toContain(CREDENTIAL);
    expect(seen[0]?.headers).not.toHaveProperty("proxy-authorization");
  });

  it("reaches a cleartext upstream too", async () => {
    const { result } = await send(`http://upstream.test:${plainPort}/`);
    expect(result._unsafeUnwrap().body).toBe("hello");
  });

  it.each(["/gzip", "/deflate", "/br", "/both"])("decodes %s", async (path) => {
    expect((await send(secure(path))).result._unsafeUnwrap().body).toBe("hello");
  });

  it("leaves a coding it does not know, and a body that HEAD has none of", async () => {
    for (const path of ["/unknown", "/half-known"]) {
      expect((await send(secure(path))).result._unsafeUnwrap().body).toBe("as it is");
    }
    for (const path of ["/gzip", "/deflate", "/br"]) {
      const { result } = await send(secure(path), { method: "HEAD" });
      expect(result._unsafeUnwrap()).toMatchObject({ status: 200, body: "" });
    }
  });

  it("returns a redirect and an upstream's own 502 as values", async () => {
    expect((await send(secure("/redirect"))).result._unsafeUnwrap()).toMatchObject({
      status: 302,
      headers: { location: "http://elsewhere.test/" },
    });
    expect((await send(secure("/502"))).result._unsafeUnwrap()).toMatchObject({
      status: 502,
      body: "theirs",
    });
    expect(seen).toHaveLength(2);
  });

  it("joins a repeated header", async () => {
    const { headers } = (await send(secure("/repeated"))).result._unsafeUnwrap();
    expect(headers["set-cookie"]).toMatch(/b=2/);
  });

  it("returns a shadow run's write as the proxy answers it", async () => {
    world.shadow = true;
    const { result } = await send(secure("/v1"), { method: "POST", body: "x" });

    expect(result._unsafeUnwrap()).toMatchObject({ status: 202, body: '{"shadowed":true}' });
    expect(seen).toEqual([]);
  });

  it.each([
    ["a host off the allowlist", "https://other.test/", "blocked_destination", "host_not_allowed"],
    ["a port off it", "https://private.test:8443/", "blocked_destination", "host_not_allowed"],
    ["a private address", "https://private.test/", "blocked_destination", "/"],
    ["a host with no address", "https://gone.test/", "network_error", "/"],
  ])("refuses %s", async (_name, url, kind, row) => {
    expect(await refused(send(url))).toMatchObject({ kind, byProxy: true });
    expect(recorded).toEqual([row]);
    expect(seen).toEqual([]);
  });

  it("says how to allow a port, naming the origin alone", async () => {
    const { message } = await refused(send(`https://private.test:8443/${PLANTED}?k=${PLANTED}`));
    expect(message).toContain("https://private.test:8443 refused");
    expect(message).toContain("`host:port` that port alone");
    expect(message).not.toContain(PLANTED);
  });

  it("fails once the run is not in flight", async () => {
    world.admission = "revoked";
    expect(await refused(send(secure("/")))).toMatchObject({
      kind: "network_error",
      message: expect.stringContaining("no longer in flight"),
    });
    expect(seen).toEqual([]);
  });

  it("fails for a bound secret that has no value, recorded by the proxy alone", async () => {
    const destination = `https://upstream.test:${tlsPort}/*`;
    const binding = { destination, location: "header", header: "X-Api-Key: {{value}}" } as const;
    world.bound = [{ name: "key", binding }];
    const headers = { "x-api-key": secretPlaceholder(KEY, RUN, "key") };

    expect(await refused(send(secure("/"), { headers }))).toMatchObject({
      kind: "network_error",
      message: expect.stringContaining("a secret bound to it is not configured"),
      byProxy: true,
    });
    expect(recorded).toEqual(["credential_unavailable"]);
    expect(seen).toEqual([]);
  });

  it("names a body over the request cap", async () => {
    const body = "x".repeat(EGRESS_REQUEST_CAP_BYTES + 1);
    expect(await refused(send(secure("/"), { method: "POST", body }))).toMatchObject({
      kind: "request_too_large",
      byProxy: true,
    });
    expect(seen).toEqual([]);
  });

  it("stops a small body that decodes past the response cap", async () => {
    expect(await refused(send(secure("/bomb")))).toMatchObject({ kind: "response_too_large" });
  });

  it.each(["/cut", "/not-gzip"])(
    "fails a response that breaks off or does not decode: %s",
    async (path) => {
      expect(await refused(send(secure(path)))).toMatchObject({
        kind: "network_error",
        byProxy: true,
      });
    },
  );

  it("times out, and ends with its run", async () => {
    expect(await refused(send(secure("/hang"), { timeoutMs: 200 }))).toMatchObject({
      kind: "timeout",
    });
    const run = new AbortController();
    const pending = refused(send(secure("/hang"), {}, { signal: run.signal }));
    setTimeout(() => run.abort(), 100);
    expect(await pending).toMatchObject({ kind: "network_error" });
  });

  it("reaches nothing with the proxy down, and leaves the row to the caller", async () => {
    const free = createTcpServer();
    const nobody = join(dir, "nobody");
    await listenOnSocket(free, nobody);
    free.close();
    await once(free, "close");

    expect(await refused(send(secure("/"), {}, { socketPath: nobody }))).toMatchObject({
      kind: "network_error",
      message: expect.stringContaining("egress proxy is not answering"),
      byProxy: false,
    });
    expect(seen).toEqual([]);
  });

  it.each([
    ["a malformed header", () => secure("/"), { headers: { "x-key": `${PLANTED}\na: b` } }],
    ["credentials in the url", () => `https://u:${PLANTED}@upstream.test/`, {}],
    ["a GET with a body", () => secure("/"), { body: PLANTED }],
  ])("refuses %s without quoting it", async (_name, url, request) => {
    const refusal = await refused(send(url(), request));
    expect(refusal).toMatchObject({ kind: "invalid_args", byProxy: false });
    expect(refusal.message).not.toContain(PLANTED);
    expect(recorded).toEqual([]);
  });

  it("never quotes a path, a query or a header in a failure", async () => {
    const answer = await send(`https://other.test/${PLANTED}?key=${PLANTED}`, {
      headers: { authorization: PLANTED },
    });
    const { message } = answer.result._unsafeUnwrapErr();
    expect(message).toContain("https://other.test");
    expect(answer.target).toBe("https://other.test");
    expect(message).not.toContain(PLANTED);
  });
});

describe("proxiedCtxHttp, to a bare listener", () => {
  /** A listener in the proxy's place, which shows what the client puts on the wire. */
  async function listening(handle: RequestListener): Promise<string> {
    const server = createHttpServer(handle);
    const at = join(dir, "bare");
    await listenOnSocket(server, at);
    closers.push(() => {
      server.closeAllConnections();
      server.close();
    });
    return at;
  }

  it("names the url without its fragment, and frames the body itself", async () => {
    const got: Array<{ url: string | undefined; headers: Record<string, unknown> }> = [];
    const at = await listening((request, response) => {
      got.push({ url: request.url, headers: request.headers });
      request.resume().once("end", () => response.end());
    });
    await send(
      "https://upstream.test/a?b=1#top",
      { method: "POST", headers: { "transfer-encoding": "chunked", te: "trailers" }, body: "hé" },
      { socketPath: at },
    );

    expect(got).toMatchObject([
      {
        url: "https://upstream.test/a?b=1",
        headers: { host: "upstream.test", "content-length": "3" },
      },
    ]);
    expect(got[0]?.headers).not.toHaveProperty("transfer-encoding");
    expect(got[0]?.headers).not.toHaveProperty("te");
  });

  it("asks for a row when the connection ends before any answer", async () => {
    const at = await listening((request) => request.socket.destroy());
    expect(await refused(send(secure("/"), {}, { socketPath: at }))).toMatchObject({
      kind: "network_error",
      message: expect.stringContaining("before a whole response"),
      byProxy: false,
    });
  });

  it.each([
    ["credential_missing", false],
    ["unavailable", false],
    ["credential_revoked", true],
    ["upstream_error", true],
  ])("asks for a row where the proxy wrote none: %s", async (reason, byProxy) => {
    const at = await listening((_request, response) => {
      response.writeHead(407, { [EGRESS_REASON_HEADER]: reason }).end();
    });
    expect(await refused(send(secure("/"), {}, { socketPath: at }))).toMatchObject({
      kind: "network_error",
      byProxy,
    });
  });

  it("leaves a body with more codings than it will hold decoders for", async () => {
    const at = await listening((_request, response) => {
      response.writeHead(200, { "content-encoding": Array(6).fill("gzip").join(", ") }).end("raw");
    });
    const { result } = await send(secure("/"), {}, { socketPath: at });
    expect(result._unsafeUnwrap().body).toBe("raw");
  });

  it("closes the connection of a refusal that never ends", async () => {
    const closed = Promise.withResolvers<void>();
    const at = await listening((request, response) => {
      request.socket.once("close", () => closed.resolve());
      response.writeHead(403, { [EGRESS_REASON_HEADER]: "host_not_allowed" }).write("x");
    });
    expect(await refused(send(secure("/"), {}, { socketPath: at }))).toMatchObject({
      kind: "blocked_destination",
    });
    await closed.promise;
  });

  it("takes a reason it does not know for the upstream's", async () => {
    const at = await listening((_request, response) => {
      response.writeHead(200, { [EGRESS_REASON_HEADER]: "constructor" }).end("theirs");
    });
    const { result } = await send(secure("/"), {}, { socketPath: at });
    expect(result._unsafeUnwrap()).toMatchObject({ status: 200, body: "theirs" });
  });
});
