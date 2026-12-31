import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Service } from "../agent/service.js";
import type { Database, Transactor } from "../db/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { expectDefined } from "../test/assertions.js";
import { toolCallContext } from "../test/factories.js";
import { approvePinnedTool } from "../test/mcp.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { HostRunner } from "./client/runner.js";
import { McpRegistryImpl } from "./registry.js";
import { DrizzleMcpStore } from "./store/index.js";

/**
 * A conversation's calls through the registry, the pool and the SDK's client
 * to a real Streamable HTTP server that restarts between them, which forgets
 * its sessions and answers their ids with 404.
 */

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

/** One run of a server whose `visit` tool answers how often its session has called it. */
async function startServer(port: number) {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const visits: string[] = [];

  async function openSession(): Promise<StreamableHTTPServerTransport> {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
      },
    });
    const server = new Server({ name: "visits", version: "1" }, { capabilities: { tools: {} } });
    let count = 0;
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [{ name: "visit", description: "d", inputSchema: { type: "object" } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      count++;
      visits.push(String(params.arguments?.by));
      return { content: [{ type: "text", text: `visit ${count}` }] };
    });
    // The SDK's getters are typed `| undefined`, which `exactOptionalPropertyTypes` refuses.
    await server.connect(transport as Transport);
    return transport;
  }

  const http: HttpServer = createServer(async (req, res) => {
    // Else a call right after a restart can go out on a pooled socket the stop closed.
    res.setHeader("connection", "close");
    const id = req.headers["mcp-session-id"];
    const transport = typeof id === "string" ? sessions.get(id) : await openSession();
    if (transport === undefined) res.writeHead(404).end("Session not found");
    else await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, "127.0.0.1", resolve);
  });
  const stop = async () => {
    const closed = new Promise((resolve) => http.close(resolve));
    http.closeAllConnections();
    await closed;
  };
  cleanups.push(stop);
  return { port: (http.address() as AddressInfo).port, sessions, visits, stop };
}

/** A registry with the server's `visit` tool approved. */
async function visitTool(port: number) {
  const registry = new McpRegistryImpl({
    store: new DrizzleMcpStore(),
    secrets: mock<SecretsStore>(),
    runInTx: tx,
    runner: new HostRunner(),
    callTimeoutMs: 5_000,
    idleEvictionMs: 60_000,
    maxSessionsPerServer: 10,
    toolBudget: 25,
    onApprovalsWithdrawn: () => {},
  });
  cleanups.push(() => registry.stop());
  const config = { transport: "http" as const, url: `http://127.0.0.1:${port}/mcp`, headers: {} };
  const server = (
    await registry.addServer({ name: "visits", config, enabled: true })
  )._unsafeUnwrap();
  (await registry.approveServer(server.id))._unsafeUnwrap();
  await approvePinnedTool(registry, server.id, "visit");
  const [tool] = await registry.resolveTools({ profile: { toolSet: ["mcp__*"], private: false } });
  const { handler } = expectDefined(tool, "visit tool");
  return async (conversationId: string, by: string) =>
    (
      await handler({ by }, mock<Service>(), toolCallContext(by, { conversationId }))
    )._unsafeUnwrap();
}

describe("a conversation whose HTTP server restarts", () => {
  it("carries on in a new session, running each call once", async () => {
    const before = await startServer(0);
    const visit = await visitTool(before.port);
    expect(await visit("conv-a", "a1")).toContain("visit 1");
    expect(await visit("conv-a", "a2")).toContain("visit 2");

    await before.stop();
    const after = await startServer(before.port);

    const repeated = await visit("conv-a", "a3");
    expect(repeated).toContain("visit 1");
    expect(repeated).toContain("sent again in a new one");
    expect(repeated).toContain("may be gone");
    const next = await visit("conv-a", "a4");
    expect(next).toContain("visit 2");
    expect(next).not.toContain("a new one");
    expect(after.visits).toEqual(["a3", "a4"]);
    expect(after.sessions.size).toBe(1);
  });

  it("opens one new session for a conversation's calls at once, and one for each conversation", async () => {
    const before = await startServer(0);
    const visit = await visitTool(before.port);
    await visit("conv-a", "a1");
    await visit("conv-b", "b1");

    await before.stop();
    const after = await startServer(before.port);

    await Promise.all(["a2", "a3", "a4"].map((by) => visit("conv-a", by)));
    expect(after.sessions.size).toBe(1);
    await visit("conv-b", "b2");
    expect(after.sessions.size).toBe(2);
    expect(after.visits.toSorted()).toEqual(["a2", "a3", "a4", "b2"]);
  });
});
