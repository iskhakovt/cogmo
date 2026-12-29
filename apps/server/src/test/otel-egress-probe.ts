import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls } from "node:tls";
import { trace } from "@opentelemetry/api";
import { generateCACertificate } from "mockttp";
import { mintEgressCredential, proxyAuthorization } from "../skills/egress/credential.js";
import { proxiedCtxHttp } from "../skills/egress/proxied-ctx-http.js";
import { startEgressProxy } from "../skills/egress/proxy.js";
import { everyLimits } from "./egress-limits.js";

/**
 * The app entry `otel.test.ts` bundles beside `otel.js` and runs under
 * `node --import ./otel.js`: the egress proxy, sent one request by
 * `ctx.http`'s client and one through a tunnel, inside an active span. The
 * test expects neither's path in the export, nor any trace context at the
 * upstream, whose port is the one argument.
 */

const upstream = Number(process.argv[2]);
const key = new Uint8Array(32);
const credential = mintEgressCredential(key, {
  class: "run",
  runId: "0190a5f0-0000-7000-8000-000000000001",
});
const dir = await mkdtemp(join(tmpdir(), "otel-"));
const socketPath = join(dir, "proxy.sock");
const proxy = await startEgressProxy({
  socketPath,
  ca: await generateCACertificate({}),
  credentialKey: key,
  audit: {
    begin: async () => "row",
    complete: async () => undefined,
    refused: async () => undefined,
    shadowed: async () => undefined,
  },
  admit: async (subject) => ({
    kind: "admitted",
    subject,
    allow: [`upstream.test:${upstream}`],
    limits: "run",
    shadow: false,
    bound: [],
  }),
  secrets: async () => new Map(),
  gate: { connections: 10, connectionsPerCredential: 5, unauthenticatedMs: 5_000 },
  tunnel: {
    limits: everyLimits({ responseBytes: 100_000, connectionMs: 10_000 }),
    dnsTimeoutMs: 1_000,
    connectTimeoutMs: 1_000,
    resolve: async () => ["127.0.0.1"],
    isBlocked: () => false,
  },
});

/** Requests `path` over TLS inside a `CONNECT`; the proxy answers it, whatever becomes of it upstream. */
function tunnelled(path: string): Promise<void> {
  return new Promise((done, failed) => {
    const socket = connect(socketPath);
    socket.once("error", failed);
    socket.write(
      `CONNECT upstream.test:${upstream} HTTP/1.1\r\nHost: upstream.test:${upstream}\r\n` +
        `Proxy-Authorization: ${proxyAuthorization(credential)}\r\n\r\n`,
    );
    socket.once("data", () => {
      const tls = connectTls({ socket, servername: "upstream.test", rejectUnauthorized: false });
      tls.once("error", failed);
      tls.once("close", () => done());
      tls.resume();
      tls.write(`GET ${path} HTTP/1.1\r\nHost: upstream.test:${upstream}\r\n\r\n`);
    });
  });
}

await trace.getTracer("otel-egress-probe").startActiveSpan("probe", async (span) => {
  const sent = await proxiedCtxHttp({
    socketPath,
    credential,
    signal: new AbortController().signal,
  }).send({
    method: "GET",
    url: new URL(`http://upstream.test:${upstream}/planted-client`),
    headers: {},
    body: null,
    timeoutMs: 5_000,
  });
  if (sent.result.isErr()) throw new Error(sent.result.error.message);
  await tunnelled("/planted-tunnel");
  span.end();
});
await proxy.close();
await rm(dir, { recursive: true, force: true });
// `otel.ts` answers it by flushing; see `otel-pino-probe.ts`.
const running = setInterval(() => {}, 60_000);
process.once("SIGTERM", () => clearInterval(running));
process.kill(process.pid, "SIGTERM");
