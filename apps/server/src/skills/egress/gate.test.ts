import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Mockttp } from "mockttp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { type GateOptions, openGate } from "./gate.js";

/** Stands in for a started mockttp server, with `listeners` on its HTTP/1 server. */
function serverWith(listeners: ReadonlyArray<string>, fields: object = {}): Mockttp {
  const http = createServer();
  for (const event of listeners) http.on(event, () => undefined);
  const combined = Object.assign(createServer(), {
    _httpServer: http,
    _http2Server: createServer(),
    ...fields,
  });
  if (listeners.includes("clientError")) combined.on("clientError", () => undefined);
  // A partial of a third-party class whose internals the gate reads by name.
  return { server: combined } as unknown as Mockttp;
}

const EVENTS = [
  "connect",
  "request",
  "checkContinue",
  "checkExpectation",
  "upgrade",
  "clientError",
];

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gate-"));
});

afterAll(() => rm(dir, { recursive: true, force: true }));

const options = (): GateOptions => ({
  socketPath: join(dir, "s"),
  credentialKey: new Uint8Array(32),
  limits: { connections: 1, connectionsPerCredential: 1, unauthenticatedMs: 100 },
  admit: mock<GateOptions>().admit,
  refused: async () => undefined,
  failed: () => "upstream_error",
});

describe("a mockttp the gate does not fit", () => {
  it("opens over one that has every part", async () => {
    const gate = await openGate(serverWith(EVENTS), options());
    const client = connect(join(dir, "s"));
    await expect(once(client, "connect")).resolves.toEqual([]);
    client.destroy();

    await gate.close();
  });

  it.each(["_httpServer", "_http2Server"])("does not open without its %s", async (field) => {
    const listen = vi.spyOn(Server.prototype, "listen");
    await expect(openGate(serverWith(EVENTS, { [field]: {} }), options())).rejects.toThrow(field);

    expect(listen).not.toHaveBeenCalled();
    listen.mockRestore();
  });

  it.each(EVENTS)("does not open when nothing answers its '%s'", async (missing) => {
    const listen = vi.spyOn(Server.prototype, "listen");
    const server = serverWith(EVENTS.filter((event) => event !== missing));
    await expect(openGate(server, options())).rejects.toThrow(`'${missing}'`);

    expect(listen).not.toHaveBeenCalled();
    listen.mockRestore();
  });
});
