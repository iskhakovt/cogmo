import { type ChildProcess, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { expectDefined } from "../test/assertions.js";
import { approvePinnedTool } from "../test/mcp.js";
import { createTestDatabase } from "../test/pglite.js";
import { HostRunner } from "./client/runner.js";
import { McpRegistryImpl } from "./registry.js";
import { DrizzleMcpStore } from "./store/index.js";

const require = createRequire(import.meta.url);

/**
 * HTTP MCP transport integration test. Spawns
 * `@modelcontextprotocol/server-everything streamableHttp` on a port the system picks,
 * reads the port it bound from its stderr, and drives the full
 * pipeline through `McpRegistryImpl` against the real Streamable-HTTP
 * endpoint at `/mcp`:
 *
 *   addServer(http) → approveServer (POST + SSE handshake) → approveTool
 *     → resolveTools → invoke echo → tear down with explicit terminateSession
 *
 * No mocks below the registry interface. Verifies the same contract the
 * stdio integration test pins, but over a TLS-shaped HTTP/JSON-RPC channel.
 */

const SERVER_EVERYTHING_PATH = require.resolve(
  "@modelcontextprotocol/server-everything/dist/index.js",
);

const dummySecrets: SecretsStore = mock<SecretsStore>();

let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleMcpStore;
let registry: McpRegistryImpl;
let serverProc: ChildProcess;
let serverUrl: string;

/**
 * Preloaded into the server: it takes port 0 but reports the port it was
 * asked for, and reports it even when the bind fails.
 */
const REPORT_BOUND_PORT = `data:text/javascript,${encodeURIComponent(`
  import { subscribe } from "node:diagnostics_channel";
  subscribe("tracing:net.server.listen:asyncEnd", ({ server }) =>
    console.error("bound to port " + server.address().port + ";"));
`)}`;

/** The port `proc` binds; rejects with what it said when it ends first. */
function boundPort(proc: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    // Accumulated, since the line can land split across two `data` events.
    let stderr = "";
    const timer = setTimeout(
      () => reject(new Error(`server-everything did not become ready in 15s:\n${stderr}`)),
      15_000,
    );
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const port = /bound to port (\d+);/.exec(stderr)?.[1];
      if (port === undefined) return;
      clearTimeout(timer);
      resolve(Number(port));
    });
    proc.once("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`server-everything exited before ready (code=${code}):\n${stderr}`));
    });
  });
}

beforeAll(async () => {
  serverProc = spawn(
    process.execPath,
    ["--import", REPORT_BOUND_PORT, SERVER_EVERYTHING_PATH, "streamableHttp"],
    { env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  serverUrl = `http://127.0.0.1:${await boundPort(serverProc)}/mcp`;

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
}, 30_000);

afterAll(async () => {
  await registry?.stop();
  await close?.();
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill("SIGTERM");
    // Give the process a moment to exit cleanly; force-kill if it doesn't.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        serverProc.kill("SIGKILL");
        resolve();
      }, 2_000);
      serverProc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
});

describe("MCP HTTP end-to-end against server-everything streamableHttp", () => {
  it("approves the server, lists real tools, dispatches `echo` over HTTP", async () => {
    const server = (
      await registry.addServer({
        name: "everything_http",
        config: {
          transport: "http",
          url: serverUrl,
          headers: {},
        },
        enabled: true,
      })
    )._unsafeUnwrap();

    expect(await registry.approveServer(server.id)).toEqual(ok(undefined));
    const refreshed = await tx((trx) => store.getServerById(trx, server.id));
    expect(refreshed?.approvalStatus).toBe("approved");

    const pins = await tx((trx) => store.getToolPins(trx, server.id));
    const pinNames = pins.map((p) => p.toolName);
    expect(pinNames).toContain("echo");
    expect(pins.length).toBeGreaterThan(1);
    expect(pins.every((p) => p.schemaHash.length === 64)).toBe(true);

    await approvePinnedTool(registry, server.id, "echo");
    const tools = await registry.resolveTools({
      profile: { toolSet: ["mcp__everything_http__*"], private: false },
    });
    expect(tools.map((t) => t.name)).toEqual(["mcp__everything_http__echo"]);

    const echoSpec = expectDefined(tools[0], "echo tool");
    const result = (
      await echoSpec.handler({ message: "hello http mcp" }, {} as never)
    )._unsafeUnwrap();
    expect(result).toMatch(/hello http mcp/);
  });
});
