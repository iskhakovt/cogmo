import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { listenOnLoopback } from "./listen.js";
import { probeEgressProxy } from "./probe.js";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function answering(listener: RequestListener): Promise<number> {
  const server = createServer(listener);
  closers.push(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  });
  return listenOnLoopback(server, 0);
}

describe("probeEgressProxy", () => {
  it("takes the proxy's own refusal for health", async () => {
    const asked: Array<string | undefined> = [];
    const port = await answering((request, response) => {
      asked.push(request.url);
      response.writeHead(407, { "x-cogmo-egress": "credential_missing" }).end();
    });

    expect(await probeEgressProxy(port, 1_000)).toBe(true);
    expect(asked).toEqual(["http://probe.invalid/"]);
  });

  it.each([
    ["another server's 407", 407, {}],
    ["another refusal", 407, { "x-cogmo-egress": "credential_revoked" }],
    ["an answer", 200, { "x-cogmo-egress": "credential_missing" }],
  ])("takes %s for none", async (_name, status, headers) => {
    const port = await answering((_request, response) => {
      response.writeHead(status, headers).end();
    });

    expect(await probeEgressProxy(port, 1_000)).toBe(false);
  });

  it("gives up at its timeout, and on a closed port", async () => {
    const port = await answering(() => undefined);

    expect(await probeEgressProxy(port, 50)).toBe(false);
    expect(await probeEgressProxy(1, 1_000)).toBe(false);
  });
});
