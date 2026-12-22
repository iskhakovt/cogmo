import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type PinTunnel, type PinTunnelOptions, startPinTunnel } from "./pin-tunnel.js";

const LOCAL = "127.0.0.1";
const open: Array<{ close(): unknown }> = [];

afterEach(async () => {
  for (const item of open.splice(0)) await item.close();
});

async function upstream(
  onSocket: (socket: Socket) => void,
): Promise<{ port: number; seen: number[] }> {
  const seen: number[] = [];
  const server: Server = createServer((socket) => {
    seen.push(1);
    socket.on("error", () => undefined);
    onSocket(socket);
  });
  server.listen(0, LOCAL);
  await once(server, "listening");
  open.push(server);
  return { port: (server.address() as AddressInfo).port, seen };
}

async function tunnel(over: Partial<PinTunnelOptions> = {}): Promise<PinTunnel> {
  const started = await startPinTunnel({
    limits: { run: { responseBytes: 1_000, connectionMs: 2_000 } },
    dnsTimeoutMs: 200,
    connectTimeoutMs: 200,
    resolve: async () => [LOCAL],
    isBlocked: (address) => address !== LOCAL,
    ...over,
  });
  open.push(started);
  return started;
}

/** Everything a `CONNECT` through `url` reads, and the error that ended it. */
function connectVia(
  url: string,
  authority: string,
  send = "",
): Promise<{ text: string; error: string | null }> {
  const { port, username, password } = new URL(url);
  const auth = Buffer.from(`${username}:${password}`).toString("base64");
  return new Promise((resolve) => {
    let text = "";
    let error: string | null = null;
    const socket = connect(Number(port), LOCAL, () =>
      socket.write(
        `CONNECT ${authority} HTTP/1.1\r\nhost: x\r\nproxy-authorization: Basic ${auth}\r\n\r\n${send}`,
      ),
    );
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
    });
    socket.on("error", (e: NodeJS.ErrnoException) => {
      error = e.code ?? "error";
    });
    socket.on("close", () => resolve({ text, error }));
  });
}

describe("the pin tunnel", () => {
  it("carries both directions, counts them, and hands the record over once", async () => {
    const { port } = await upstream((socket) => socket.once("data", (d) => socket.end(`<${d}>`)));
    const t = await tunnel();
    const since = performance.now();
    const got = await connectVia(t.urlFor("run"), `api.test:${port}`, "ping");

    expect(got.text).toMatch(/^HTTP\/1\.1 200 .*\r\n\r\n<ping>$/);
    const record = t.claim("run", "api.test", since);
    expect(record).toMatchObject({ requestBytes: 4, responseBytes: 6 });
    await vi.waitFor(() => expect(record?.end).toEqual({ kind: "closed" }));
    expect(t.claim("run", "api.test", since)).toBeNull();
  });

  it("refuses a connect without its token", async () => {
    const { port, seen } = await upstream((socket) => socket.end());
    const t = await tunnel();
    const wrong = t.urlFor("run").replace(/:[^:@]+@/, `:${"x".repeat(43)}@`);

    expect((await connectVia(wrong, `api.test:${port}`)).text).toContain("407");
    expect(seen).toEqual([]);
  });

  it.each([
    ["the only address", ["10.0.0.1"]],
    ["one address of two", [LOCAL, "10.0.0.1"]],
  ])("refuses a host when %s is blocked", async (_name, addresses) => {
    const { port, seen } = await upstream((socket) => socket.end());
    const t = await tunnel({ resolve: async () => addresses });
    const got = await connectVia(t.urlFor("run"), `api.test:${port}`);

    expect(got.text).toContain("x-cogmo-egress: blocked_address");
    expect(seen).toEqual([]);
    expect(t.claim("run", "api.test", 0)?.end).toEqual({
      kind: "refused",
      reason: "blocked_address",
    });
  });

  it("checks an address given as itself, under the real guard", async () => {
    const { port, seen } = await upstream((socket) => socket.end());
    const resolve = vi.fn(async () => [LOCAL]);
    // Without `isBlocked`, so the guard is the production one.
    const t = await startPinTunnel({
      limits: { run: { responseBytes: 1_000, connectionMs: 2_000 } },
      dnsTimeoutMs: 200,
      connectTimeoutMs: 200,
      resolve,
    });
    open.push(t);

    for (const authority of [`127.0.0.1:${port}`, `[::1]:${port}`, `[::ffff:127.0.0.1]:${port}`]) {
      expect((await connectVia(t.urlFor("run"), authority)).text).toContain("blocked_address");
    }
    expect(resolve).not.toHaveBeenCalled();
    expect((await connectVia(t.urlFor("run"), `api.test:${port}`)).text).toContain(
      "blocked_address",
    );
    expect(seen).toEqual([]);
  });

  it("resolves once per connection, so the address checked is the one connected", async () => {
    const { port } = await upstream((socket) => socket.end("ok"));
    const answers = [[LOCAL], ["10.0.0.1"]];
    const resolve = vi.fn(async () => answers.shift() ?? []);
    const t = await tunnel({ resolve });

    expect((await connectVia(t.urlFor("run"), `api.test:${port}`)).text).toContain("ok");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect((await connectVia(t.urlFor("run"), `api.test:${port}`)).text).toContain(
      "blocked_address",
    );
  });

  it("answers upstream_error for a name without an address, and for a closed port", async () => {
    const none = await tunnel({ resolve: async () => [] });
    expect((await connectVia(none.urlFor("run"), "api.test:80")).text).toContain("upstream_error");
    const t = await tunnel();
    expect((await connectVia(t.urlFor("run"), "api.test:1")).text).toContain("upstream_error");
  });

  it("resets a connection that passes the byte cap", async () => {
    const { port } = await upstream((socket) => socket.write(Buffer.alloc(1_001, "x")));
    const t = await tunnel();
    const got = await connectVia(t.urlFor("run"), `api.test:${port}`);

    expect(got.error).toBe("ECONNRESET");
    expect(got.text).not.toContain("x".repeat(1_001));
    expect(t.claim("run", "api.test", 0)?.end).toEqual({ kind: "too_large" });
  });

  it("resets a connection at its time limit", async () => {
    const { port } = await upstream(() => undefined);
    const t = await tunnel({ limits: { run: { responseBytes: 1_000, connectionMs: 100 } } });
    const got = await connectVia(t.urlFor("run"), `api.test:${port}`);

    expect(got.error).toBe("ECONNRESET");
    expect(t.claim("run", "api.test", 0)?.end).toEqual({ kind: "timeout" });
  });

  it("drops the upstream when its client leaves", async () => {
    const closed = vi.fn();
    const { port, seen } = await upstream((socket) => socket.once("close", closed));
    const t = await tunnel();
    const { port: at, username, password } = new URL(t.urlFor("run"));
    const client = connect(Number(at), LOCAL, () =>
      client.write(
        `CONNECT api.test:${port} HTTP/1.1\r\nhost: x\r\nproxy-authorization: Basic ${Buffer.from(`${username}:${password}`).toString("base64")}\r\n\r\n`,
      ),
    );
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    client.destroy();

    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  });
});
