import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { listenOnSocket } from "./listen.js";
import { probeEgressProxy } from "./probe.js";

let socketPath: string;
const closers: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  socketPath = join(await mkdtemp(join(tmpdir(), "probe-")), "s");
});

afterAll(() => rm(dirname(socketPath), { recursive: true, force: true }));

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function answering(listener: RequestListener): Promise<void> {
  const server = createServer(listener);
  closers.push(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  });
  await listenOnSocket(server, socketPath);
}

describe("probeEgressProxy", () => {
  it("takes the proxy's own refusal for health", async () => {
    const asked: Array<string | undefined> = [];
    await answering((request, response) => {
      asked.push(request.url);
      response.writeHead(407, { "x-cogmo-egress": "credential_missing" }).end();
    });

    expect(await probeEgressProxy(socketPath, 1_000)).toBe(true);
    expect(asked).toEqual(["http://probe.invalid/"]);
  });

  it.each([
    ["another server's 407", 407, {}],
    ["another refusal", 407, { "x-cogmo-egress": "credential_revoked" }],
    ["an answer", 200, { "x-cogmo-egress": "credential_missing" }],
  ])("takes %s for none", async (_name, status, headers) => {
    await answering((_request, response) => {
      response.writeHead(status, headers).end();
    });

    expect(await probeEgressProxy(socketPath, 1_000)).toBe(false);
  });

  it("gives up at its timeout, and where nothing listens", async () => {
    await answering(() => undefined);

    expect(await probeEgressProxy(socketPath, 50)).toBe(false);
    expect(await probeEgressProxy(`${socketPath}-none`, 1_000)).toBe(false);
  });
});
