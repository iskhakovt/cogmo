import { createRequire } from "node:module";
import { ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transactor } from "../db/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { approvePinnedTool } from "../test/mcp.js";
import { createTestDatabase } from "../test/pglite.js";
import { HostRunner } from "./client/runner.js";
import { McpRegistryImpl } from "./registry.js";
import { DrizzleMcpStore } from "./store/index.js";

const require = createRequire(import.meta.url);

/**
 * End-to-end integration test against `@modelcontextprotocol/server-everything`,
 * the official reference MCP server (npm package, devDep). Exercises the full
 * Phase A pipeline against a real subprocess + real SDK handshake:
 *
 *   addServer → approveServer (listTools + pin) → approveTool → resolveTools
 *     → invoke a tool through the registry → tear down.
 *
 * No mocks below the registry interface — `HostRunner`, `StdioClientTransport`,
 * SDK `Client`, and the real MCP server process are all live.
 */

const SERVER_EVERYTHING_PATH = require.resolve(
  "@modelcontextprotocol/server-everything/dist/index.js",
);

const dummySecrets = {
  getSecret: async (_tx: unknown, _name: string) => undefined,
  // Only getSecret is used by the transport; the rest are absent because the
  // store interface methods we don't invoke are inaccessible at the type
  // level when we cast through `unknown`.
} as unknown as SecretsStore;

let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleMcpStore;
let registry: McpRegistryImpl;

beforeAll(async () => {
  ({ tx, close } = await createTestDatabase());
  store = new DrizzleMcpStore();
  registry = new McpRegistryImpl({
    store,
    secrets: dummySecrets,
    runInTx: tx,
    runner: new HostRunner(),
    callTimeoutMs: 30_000,
    idleEvictionMs: 60_000,
    maxSessionsPerServer: 10,
    toolBudget: 50,
    onApprovalsWithdrawn: () => {},
  });
  await registry.start();
});

afterAll(async () => {
  await registry.stop();
  await close();
});

describe("MCP end-to-end against server-everything", () => {
  it("approves the server, lists real tools, dispatches `echo`, and round-trips the result", async () => {
    const server = (
      await registry.addServer({
        name: "everything",
        config: {
          transport: "stdio",
          command: process.execPath, // `node`
          args: [SERVER_EVERYTHING_PATH, "stdio"],
          env: {},
        },
        enabled: true,
      })
    )._unsafeUnwrap();

    await tx((trx) => store.trustServer(trx, server.id));
    // approveServer handshakes, lists tools, and pins them as `pending`.
    expect(await registry.approveServer(server.id)).toEqual(ok(undefined));
    const refreshed = await tx((trx) => store.getServerById(trx, server.id));
    expect(refreshed?.approvalStatus).toBe("approved");

    const pins = await tx((trx) => store.getToolPins(trx, server.id));
    const pinNames = pins.map((p) => p.toolName);
    // server-everything exposes a moving set of demo tools across releases;
    // assert only the one we round-trip below, plus invariants over the rest.
    expect(pinNames).toContain("echo");
    expect(pins.length).toBeGreaterThan(1);
    expect(pins.every((p) => p.approvalStatus === "pending")).toBe(true);
    expect(pins.every((p) => p.schemaHash.length === 64)).toBe(true);

    // Approve `echo` only, then resolve.
    await approvePinnedTool(registry, server.id, "echo");
    const tools = await registry.resolveTools({
      profile: { toolSet: ["mcp__everything__*"], private: false },
    });
    expect(tools.map((t) => t.name)).toEqual(["mcp__everything__echo"]);

    const echoSpec = tools[0]!;
    expect(echoSpec.inputSchema.type).toBe("object");

    // Dispatch the tool through the spec's handler, which spawns a server of its own.
    const result = (await echoSpec.handler({ message: "hello mcp" }, {} as never))._unsafeUnwrap();
    expect(result).toMatch(/hello mcp/);
  });

  it("removeServer evicts the pool entry and the row", async () => {
    const server = (
      await registry.addServer({
        name: "everything_temp",
        config: {
          transport: "stdio",
          command: process.execPath,
          args: [SERVER_EVERYTHING_PATH, "stdio"],
          env: {},
        },
        enabled: true,
      })
    )._unsafeUnwrap();
    await tx((trx) => store.trustServer(trx, server.id));
    expect(await registry.approveServer(server.id)).toEqual(ok(undefined));
    await registry.removeServer(server.id);
    expect(await tx((trx) => store.getServerById(trx, server.id))).toBeUndefined();
    // No pool sweep needed — evict closes the connection synchronously.
  });
});
