import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Server, Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { everyLimits } from "../../test/egress-limits.js";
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
    limits: everyLimits({ responseBytes: 1_000, connectionMs: 2_000 }),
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
  leaveAfterMs?: number,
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
    if (leaveAfterMs !== undefined) setTimeout(() => socket.destroy(), leaveAfterMs);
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
  it("carries both directions and counts what comes back", async () => {
    const { port } = await upstream((socket) => socket.once("data", (d) => socket.end(`<${d}>`)));
    const t = await tunnel();
    const ticket = t.issue("run");
    const got = await connectVia(ticket.proxyUrl, `api.test:${port}`, "ping");

    expect(got.text).toMatch(/^HTTP\/1\.1 200 .*\r\n\r\n<ping>$/);
    await vi.waitFor(() =>
      expect(ticket.settle()).toEqual({ responseBytes: 6, end: { kind: "closed" } }),
    );
  });

  it("refuses a connect without its ticket", async () => {
    const { port, seen } = await upstream((socket) => socket.end());
    const t = await tunnel();
    const wrong = t.issue("run").proxyUrl.replace(/:[^:@]+@/, `:${"x".repeat(43)}@`);

    expect((await connectVia(wrong, `api.test:${port}`)).text).toContain("407");
    expect(seen).toEqual([]);
  });

  it("lets a ticket through once, and never once settled", async () => {
    const { port, seen } = await upstream((socket) => socket.end("ok"));
    const t = await tunnel();
    const [spent, settled] = [t.issue("run"), t.issue("run")];
    settled.settle();

    expect((await connectVia(spent.proxyUrl, `api.test:${port}`)).text).toContain("ok");
    expect((await connectVia(spent.proxyUrl, `api.test:${port}`)).text).toContain("407");
    expect((await connectVia(settled.proxyUrl, `api.test:${port}`)).text).toContain("407");
    expect(seen).toHaveLength(1);
  });

  it("tells two connections to one host apart", async () => {
    const { port } = await upstream((socket) => socket.end("ok"));
    const answers = [[LOCAL], ["10.0.0.1"]];
    const t = await tunnel({ resolve: async () => answers.shift() ?? [] });
    const [first, second] = [t.issue("run"), t.issue("run")];
    // Used in turn, read afterwards: the order of issue is not what tells them apart.
    await connectVia(second.proxyUrl, `api.test:${port}`);
    await connectVia(first.proxyUrl, `api.test:${port}`);

    expect(second.settle()).toEqual({ responseBytes: 2, end: { kind: "closed" } });
    expect(first.settle().end).toMatchObject({ kind: "refused", reason: "blocked_address" });
  });

  it.each([
    ["the only address", ["10.0.0.1"]],
    ["one address of two", [LOCAL, "10.0.0.1"]],
  ])("refuses a host when %s is blocked", async (_name, addresses) => {
    const { port, seen } = await upstream((socket) => socket.end());
    const t = await tunnel({ resolve: async () => addresses });
    const ticket = t.issue("run");
    const got = await connectVia(ticket.proxyUrl, `api.test:${port}`);

    expect(got.text).toContain("x-cogmo-egress: blocked_address");
    expect(seen).toEqual([]);
    expect(ticket.settle().end).toEqual({
      kind: "refused",
      reason: "blocked_address",
    });
  });

  it("checks an address given as itself, under the real guard", async () => {
    const { port, seen } = await upstream((socket) => socket.end());
    const resolve = vi.fn(async () => [LOCAL]);
    // Without `isBlocked`, so the guard is the production one.
    const t = await startPinTunnel({
      limits: everyLimits({ responseBytes: 1_000, connectionMs: 2_000 }),
      dnsTimeoutMs: 200,
      connectTimeoutMs: 200,
      resolve,
    });
    open.push(t);

    for (const authority of [`127.0.0.1:${port}`, `[::1]:${port}`, `[::ffff:127.0.0.1]:${port}`]) {
      expect((await connectVia(t.issue("run").proxyUrl, authority)).text).toContain(
        "blocked_address",
      );
    }
    expect(resolve).not.toHaveBeenCalled();
    expect((await connectVia(t.issue("run").proxyUrl, `api.test:${port}`)).text).toContain(
      "blocked_address",
    );
    expect(seen).toEqual([]);
  });

  it("resolves once per connection, so the address checked is the one connected", async () => {
    const { port } = await upstream((socket) => socket.end("ok"));
    const answers = [[LOCAL], ["10.0.0.1"]];
    const resolve = vi.fn(async () => answers.shift() ?? []);
    const t = await tunnel({ resolve });

    expect((await connectVia(t.issue("run").proxyUrl, `api.test:${port}`)).text).toContain("ok");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect((await connectVia(t.issue("run").proxyUrl, `api.test:${port}`)).text).toContain(
      "blocked_address",
    );
  });

  it("answers upstream_error for a name without an address, and for a closed port", async () => {
    const none = await tunnel({ resolve: async () => [] });
    expect((await connectVia(none.issue("run").proxyUrl, "api.test:80")).text).toContain(
      "upstream_error",
    );
    const t = await tunnel();
    expect((await connectVia(t.issue("run").proxyUrl, "api.test:1")).text).toContain(
      "upstream_error",
    );
  });

  it("drops the connection when resolving throws", async () => {
    const t = await tunnel({ resolve: () => Promise.reject(new Error("bug")) });
    const ticket = t.issue("run");

    expect((await connectVia(ticket.proxyUrl, "api.test:80")).text).toBe("");
    expect(ticket.settle().end).toEqual({ kind: "refused", reason: "upstream_error" });
  });

  it("resolves both families, takes either, and gives up at the timeout", async () => {
    const { port } = await upstream((socket) => socket.end("ok"));
    const v4 = vi.spyOn(Resolver.prototype, "resolve4").mockResolvedValue([LOCAL]);
    const v6 = vi.spyOn(Resolver.prototype, "resolve6").mockRejectedValue(new Error("ENODATA"));
    const cancel = vi.spyOn(Resolver.prototype, "cancel");
    // Without `resolve`, so the resolver is the production one.
    const t = await startPinTunnel({
      limits: everyLimits({ responseBytes: 1_000, connectionMs: 2_000 }),
      dnsTimeoutMs: 50,
      connectTimeoutMs: 200,
      isBlocked: (address) => address !== LOCAL,
    });
    open.push(t);
    const via = async () => (await connectVia(t.issue("run").proxyUrl, `api.test:${port}`)).text;
    try {
      expect(await via()).toContain("ok");
      v6.mockResolvedValue(["fd00::1"]);
      expect(await via()).toContain("blocked_address");

      const hung = Promise.withResolvers<string[]>();
      v4.mockReturnValue(hung.promise as never);
      v6.mockReturnValue(hung.promise as never);
      cancel.mockImplementation(() => hung.reject(new Error("ECANCELLED")));
      expect(await via()).toContain("upstream_error");
    } finally {
      for (const spy of [v4, v6, cancel]) spy.mockRestore();
    }
  });

  it("gives up on an address that does not answer, and stops once its client leaves", async () => {
    const { connect: connectReally } = Socket.prototype;
    const silent: string[] = [];
    const connects = vi.spyOn(Socket.prototype, "connect").mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      const to = addresses.find((address) => JSON.stringify(args).includes(address));
      if (to === undefined) return Reflect.apply(connectReally, this, args);
      silent.push(to);
      return this;
    });
    const addresses = ["192.0.2.1", "192.0.2.2"];
    const t = await tunnel({
      resolve: async () => addresses,
      isBlocked: () => false,
      connectTimeoutMs: 60,
    });
    try {
      expect((await connectVia(t.issue("run").proxyUrl, "api.test:80")).text).toContain(
        "upstream_error",
      );
      expect(silent.splice(0)).toEqual(addresses);

      await connectVia(t.issue("run").proxyUrl, "api.test:80", "", 20);
      await new Promise((done) => setTimeout(done, 150));
      expect(silent).toEqual(["192.0.2.1"]);
    } finally {
      connects.mockRestore();
    }
  });

  it("stops opening a connection whose ticket is settled", async () => {
    const { port, seen } = await upstream((socket) => socket.end("ok"));
    const answer = Promise.withResolvers<string[]>();
    const resolve = vi.fn(() => answer.promise);
    const t = await tunnel({ resolve });
    const ticket = t.issue("run");
    const got = connectVia(ticket.proxyUrl, `api.test:${port}`);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalled());
    ticket.settle();
    answer.resolve([LOCAL]);

    expect((await got).text).toBe("");
    expect(seen).toEqual([]);
  });

  it("resets a connection that passes the byte cap", async () => {
    const { port } = await upstream((socket) => socket.write(Buffer.alloc(1_001, "x")));
    const t = await tunnel();
    const ticket = t.issue("run");
    const got = await connectVia(ticket.proxyUrl, `api.test:${port}`);

    expect(got.error).toBe("ECONNRESET");
    expect(got.text).not.toContain("x".repeat(1_001));
    expect(ticket.settle().end).toEqual({ kind: "too_large" });
  });

  it("resets a connection at its time limit", async () => {
    const { port } = await upstream(() => undefined);
    const t = await tunnel({ limits: everyLimits({ responseBytes: 1_000, connectionMs: 100 }) });
    const ticket = t.issue("run");
    const got = await connectVia(ticket.proxyUrl, `api.test:${port}`);

    expect(got.error).toBe("ECONNRESET");
    expect(ticket.settle().end).toEqual({ kind: "timeout" });
  });

  it("drops the upstream when its client leaves", async () => {
    const closed = vi.fn();
    const { port, seen } = await upstream((socket) => socket.once("close", closed));
    const t = await tunnel();
    const { port: at, username, password } = new URL(t.issue("run").proxyUrl);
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
