import { err, ok, type Result } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { externalContent } from "../agent/envelope.js";
import type { Service } from "../agent/service.js";
import type { Database, Transactor } from "../db/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { expectDefined } from "../test/assertions.js";
import { toolCallContext } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import type { McpConnection } from "./client/client.js";
import type { Runner } from "./client/runner.js";
import type { McpServer, McpToolDescriptor } from "./config.js";
import { McpRegistryImpl } from "./registry.js";
import { DrizzleMcpStore } from "./store/index.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleMcpStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleMcpStore();
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

// --- Fakes ---

function makeRunner(toolsByServerName: Record<string, McpToolDescriptor[]>): Runner {
  return {
    async spawn(server: McpServer, _secrets, _runInTx): Promise<McpConnection> {
      const tools = toolsByServerName[server.name] ?? [];
      return {
        callTool: vi.fn(async () => ok({ content: [{ type: "text", text: "ok" }] })),
        listTools: vi.fn(async () => tools),
        onToolsChanged: vi.fn(() => () => {}),
        onClose: vi.fn(() => () => {}),
        close: vi.fn(async () => {}),
      };
    },
  };
}

const dummySecrets = {} as SecretsStore;

function makeRegistry(runner: Runner, toolBudget = 25, maxSessionsPerServer = 10) {
  return new McpRegistryImpl({
    store,
    secrets: dummySecrets,
    runInTx: tx,
    runner,
    callTimeoutMs: 30_000,
    idleEvictionMs: 60_000,
    maxSessionsPerServer,
    toolBudget,
  });
}

const stdioConfig = {
  transport: "stdio" as const,
  command: "npx",
  args: [] as string[],
  env: {} as Record<string, never>,
};

// --- Tests ---

describe("McpRegistryImpl.approveServer", () => {
  it("lists tools, pins them as pending, and flips server status to approved", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, {
        name: "github",
        config: stdioConfig,
        enabled: true,
      }),
    );
    const reg = makeRegistry(
      makeRunner({
        github: [
          {
            name: "create_pr",
            description: "Open a PR",
            inputSchema: { type: "object", properties: { repo: { type: "string" } } },
          },
          {
            name: "list_issues",
            description: "List issues",
            inputSchema: { type: "object" },
          },
        ],
      }),
    );
    await reg.approveServer(server.id);

    const refreshed = await tx((trx) => store.getServerById(trx, server.id));
    expect(refreshed?.approvalStatus).toBe("approved");

    const pins = await tx((trx) => store.getToolPins(trx, server.id));
    expect(pins.map((p) => p.toolName).sort()).toEqual(["create_pr", "list_issues"]);
    expect(pins.every((p) => p.approvalStatus === "pending")).toBe(true);

    await reg.stop();
  });

  it("preserves an approved tool's status when its schema is unchanged", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, { name: "github", config: stdioConfig, enabled: true }),
    );
    const tools: McpToolDescriptor[] = [
      { name: "create_pr", description: "Open a PR", inputSchema: { type: "object" } },
    ];
    const reg = makeRegistry(makeRunner({ github: tools }));

    await reg.approveServer(server.id);
    await tx((trx) => store.setToolApproval(trx, server.id, "create_pr", "approved"));
    // Re-running approveServer with identical tool list must not downgrade.
    await reg.approveServer(server.id);
    const pins = await tx((trx) => store.getToolPins(trx, server.id));
    expect(pins[0]?.approvalStatus).toBe("approved");

    await reg.stop();
  });

  it("downgrades an approved tool to pending when its schema mutates", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, { name: "github", config: stdioConfig, enabled: true }),
    );

    let tools: McpToolDescriptor[] = [
      { name: "create_pr", description: "Open a PR", inputSchema: { type: "object" } },
    ];
    const runner: Runner = {
      async spawn() {
        return {
          callTool: vi.fn(),
          listTools: vi.fn(async () => tools),
          onToolsChanged: vi.fn(() => () => {}),
          onClose: vi.fn(() => () => {}),
          close: vi.fn(async () => {}),
        };
      },
    };
    const reg = makeRegistry(runner);

    await reg.approveServer(server.id);
    await tx((trx) => store.setToolApproval(trx, server.id, "create_pr", "approved"));

    // Mutate the description — schema hash changes.
    tools = [
      {
        name: "create_pr",
        description: "Open a pull request (new copy)",
        inputSchema: { type: "object" },
      },
    ];
    await reg.approveServer(server.id);
    const pins = await tx((trx) => store.getToolPins(trx, server.id));
    expect(pins[0]?.approvalStatus).toBe("pending");

    await reg.stop();
  });

  it("deletes pins for tools the server no longer exposes", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, { name: "github", config: stdioConfig, enabled: true }),
    );
    let tools: McpToolDescriptor[] = [
      { name: "create_pr", description: "d", inputSchema: { type: "object" } },
      { name: "list_issues", description: "d", inputSchema: { type: "object" } },
    ];
    const runner: Runner = {
      async spawn() {
        return {
          callTool: vi.fn(),
          listTools: vi.fn(async () => tools),
          onToolsChanged: vi.fn(() => () => {}),
          onClose: vi.fn(() => () => {}),
          close: vi.fn(async () => {}),
        };
      },
    };
    const reg = makeRegistry(runner);

    await reg.approveServer(server.id);
    expect(
      (await tx((trx) => store.getToolPins(trx, server.id))).map((p) => p.toolName).sort(),
    ).toEqual(["create_pr", "list_issues"]);

    tools = [tools[0]!];
    await reg.approveServer(server.id);
    expect((await tx((trx) => store.getToolPins(trx, server.id))).map((p) => p.toolName)).toEqual([
      "create_pr",
    ]);

    await reg.stop();
  });

  it("answers an unknown server id with server_not_found", async () => {
    const reg = makeRegistry(makeRunner({}));
    const serverId = "00000000-0000-0000-0000-000000000000";
    expect(await reg.approveServer(serverId)).toEqual(err({ code: "server_not_found", serverId }));
    await reg.stop();
  });

  it("answers a failed connect with connection_failed, approving nothing", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, { name: "github", config: stdioConfig, enabled: true }),
    );
    const reg = makeRegistry({
      spawn: vi.fn(async () => {
        throw new Error("spawn ENOENT");
      }),
    });

    expect(await reg.approveServer(server.id)).toEqual(
      err({ code: "connection_failed", serverId: server.id, reason: "spawn ENOENT" }),
    );
    const refreshed = await tx((trx) => store.getServerById(trx, server.id));
    expect(refreshed?.approvalStatus).toBe("pending");
    await reg.stop();
  });

  it("answers a failed listTools with connection_failed", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, { name: "github", config: stdioConfig, enabled: true }),
    );
    const reg = makeRegistry({
      async spawn() {
        return {
          callTool: vi.fn(),
          listTools: vi.fn(async () => {
            throw new Error("tools/list timed out");
          }),
          onToolsChanged: vi.fn(() => () => {}),
          onClose: vi.fn(() => () => {}),
          close: vi.fn(async () => {}),
        };
      },
    });

    expect(await reg.approveServer(server.id)).toEqual(
      err({ code: "connection_failed", serverId: server.id, reason: "tools/list timed out" }),
    );
    await reg.stop();
  });
});

describe("McpRegistryImpl.resolveTools", () => {
  async function seedApprovedServer(name: string, tools: McpToolDescriptor[]) {
    const server = await tx((trx) =>
      store.addServer(trx, { name, config: stdioConfig, enabled: true }),
    );
    const reg = makeRegistry(makeRunner({ [name]: tools }));
    await reg.approveServer(server.id);
    for (const t of tools)
      await tx((trx) => store.setToolApproval(trx, server.id, t.name, "approved"));
    return { server, reg };
  }

  it("returns only tools whose composed name matches a glob", async () => {
    const { reg } = await seedApprovedServer("github", [
      { name: "create_pr", description: "d", inputSchema: { type: "object" } },
      { name: "list_issues", description: "d", inputSchema: { type: "object" } },
    ]);
    const tools = await reg.resolveTools({
      profile: { toolSet: ["mcp__github__list_*"], private: false },
    });
    expect(tools.map((t) => t.name)).toEqual(["mcp__github__list_issues"]);
    await reg.stop();
  });

  it("offers a private server's tools only to a private profile that names it", async () => {
    const { server, reg } = await seedApprovedServer("mail", [
      { name: "read", description: "d", inputSchema: { type: "object" } },
    ]);
    const offered = async (toolSet: string[], isPrivate: boolean) =>
      (await reg.resolveTools({ profile: { toolSet, private: isPrivate } })).map((t) => t.name);
    expect(await offered(["*"], false)).toEqual(["mcp__mail__read"]);

    expect(await tx((trx) => store.markServerPrivate(trx, server.id))).toBe(true);

    expect(await offered(["*"], false)).toEqual([]);
    expect(await offered(["!mcp__github__*"], false)).toEqual([]);
    expect(await offered(["mcp__mail__*", "mcp__mail__read"], false)).toEqual([]);
    expect(await offered(["*"], true)).toEqual([]);
    expect(await offered(["mcp__mail__*"], true)).toEqual(["mcp__mail__read"]);
    expect(await offered(["mcp__mail__read"], true)).toEqual(["mcp__mail__read"]);
    await reg.stop();
  });

  it("excludes pending tools even when the server is approved", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, { name: "github", config: stdioConfig, enabled: true }),
    );
    const reg = makeRegistry(
      makeRunner({
        github: [
          { name: "approved_tool", description: "d", inputSchema: { type: "object" } },
          { name: "pending_tool", description: "d", inputSchema: { type: "object" } },
        ],
      }),
    );
    await reg.approveServer(server.id);
    await tx((trx) => store.setToolApproval(trx, server.id, "approved_tool", "approved"));
    // pending_tool stays pending.
    const tools = await reg.resolveTools({
      profile: { toolSet: ["mcp__github__*"], private: false },
    });
    expect(tools.map((t) => t.name)).toEqual(["mcp__github__approved_tool"]);
    await reg.stop();
  });

  it("excludes tools when the server itself is not approved", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, { name: "github", config: stdioConfig, enabled: true }),
    );
    const reg = makeRegistry(
      makeRunner({
        github: [{ name: "x", description: "d", inputSchema: { type: "object" } }],
      }),
    );
    await reg.approveServer(server.id);
    await tx((trx) => store.setToolApproval(trx, server.id, "x", "approved"));
    // Manually downgrade the server.
    await tx((trx) => store.setServerApprovalStatus(trx, server.id, "needs_reapproval"));
    const tools = await reg.resolveTools({
      profile: { toolSet: ["mcp__github__*"], private: false },
    });
    expect(tools).toEqual([]);
    await reg.stop();
  });

  it("excludes disabled servers", async () => {
    const { server, reg } = await seedApprovedServer("github", [
      { name: "x", description: "d", inputSchema: { type: "object" } },
    ]);
    await tx((trx) => store.setEnabled(trx, server.id, false));
    const tools = await reg.resolveTools({
      profile: { toolSet: ["mcp__github__*"], private: false },
    });
    expect(tools).toEqual([]);
    await reg.stop();
  });

  it("returns nothing when the glob list is empty", async () => {
    await seedApprovedServer("github", [
      { name: "x", description: "d", inputSchema: { type: "object" } },
    ]);
    const reg = makeRegistry(makeRunner({}));
    expect(await reg.resolveTools({ profile: { toolSet: [], private: false } })).toEqual([]);
    await reg.stop();
  });

  it("reads every server's pins in one transaction", async () => {
    const first = await seedApprovedServer("github", [
      { name: "a", description: "d", inputSchema: { type: "object" } },
    ]);
    const second = await seedApprovedServer("linear", [
      { name: "b", description: "d", inputSchema: { type: "object" } },
    ]);
    let transactions = 0;
    const counting: Transactor = (cb) => {
      transactions += 1;
      return tx(cb);
    };
    const reg = new McpRegistryImpl({
      store,
      secrets: dummySecrets,
      runInTx: counting,
      runner: makeRunner({}),
      callTimeoutMs: 30_000,
      idleEvictionMs: 60_000,
      maxSessionsPerServer: 10,
      toolBudget: 25,
    });

    const tools = await reg.resolveTools({ profile: { toolSet: ["mcp__*"], private: false } });

    expect(tools.map((t) => t.name)).toEqual(["mcp__github__a", "mcp__linear__b"]);
    expect(transactions).toBe(1);
    await Promise.all([first.reg.stop(), second.reg.stop(), reg.stop()]);
  });

  it("caps at the budget alphabetically and drops the tail", async () => {
    const { reg } = await seedApprovedServer("github", [
      { name: "a", description: "d", inputSchema: { type: "object" } },
      { name: "b", description: "d", inputSchema: { type: "object" } },
      { name: "c", description: "d", inputSchema: { type: "object" } },
    ]);
    const tools = await reg.resolveTools({
      profile: { toolSet: ["mcp__github__*"], private: false },
      budget: 2,
    });
    expect(tools.map((t) => t.name)).toEqual(["mcp__github__a", "mcp__github__b"]);
    await reg.stop();
  });
});

describe("McpRegistryImpl sessions", () => {
  /** A browser-like server: what a session's calls set is that session's alone. */
  function statefulRunner() {
    const close = vi.fn(async () => {});
    const spawn = vi.fn<Runner["spawn"]>(async () => {
      let cookie = "none";
      return {
        callTool: async (_name, input) => {
          const before = cookie;
          if (typeof input === "object" && input !== null && "set" in input) {
            cookie = String(input.set);
          }
          return ok({ content: [{ type: "text", text: before }] });
        },
        listTools: async () => [
          { name: "cookie", description: "d", inputSchema: { type: "object" } },
        ],
        onToolsChanged: () => () => {},
        onClose: () => () => {},
        close,
      };
    });
    return { spawn, close };
  }

  async function cookieTool(runner: Runner) {
    const reg = makeRegistry(runner);
    const server = (
      await reg.addServer({ name: "browser", config: stdioConfig, enabled: true })
    )._unsafeUnwrap();
    await reg.approveServer(server.id);
    await reg.approveTool(server.id, "cookie");
    const [tool] = await reg.resolveTools({
      profile: { toolSet: ["mcp__browser__*"], private: false },
    });
    const { handler } = expectDefined(tool, "cookie tool");
    const call = async (conversationId: string, input: Record<string, unknown>) =>
      (
        await handler(input, mock<Service>(), toolCallContext("k", { conversationId }))
      )._unsafeUnwrap();
    return { reg, call };
  }

  it("keeps what one conversation's calls leave in the server from another's", async () => {
    const { reg, call } = await cookieTool(statefulRunner());
    await call("conv-a", { set: "secret-a" });

    expect(await call("conv-b", {})).toBe(externalContent("none"));
    expect(await call("conv-a", {})).toBe(externalContent("secret-a"));
    await reg.stop();
  });

  it("lists tools for approval in a session no conversation gets", async () => {
    const runner = statefulRunner();
    const { reg, call } = await cookieTool(runner);
    expect(runner.spawn).toHaveBeenCalledOnce();
    await call("conv-a", {});
    expect(runner.spawn).toHaveBeenCalledTimes(2);
    await reg.stop();
  });

  it("has closed the approval's session when approveServer returns", async () => {
    const runner = statefulRunner();
    const reg = makeRegistry(runner);
    const server = (
      await reg.addServer({ name: "browser", config: stdioConfig, enabled: true })
    )._unsafeUnwrap();

    (await reg.approveServer(server.id))._unsafeUnwrap();
    expect(runner.spawn).toHaveBeenCalledOnce();
    expect(runner.close).toHaveBeenCalledOnce();
    await reg.stop();
  });
});

describe("McpRegistryImpl at the session limit", () => {
  it("answers an approval with connection_failed while calls hold every session", async () => {
    const answer = Promise.withResolvers<Result<unknown, never>>();
    const callTool = vi.fn(() => answer.promise);
    const reg = makeRegistry(
      {
        spawn: async () => ({
          callTool,
          listTools: async () => [{ name: "x", description: "d", inputSchema: { type: "object" } }],
          onToolsChanged: () => () => {},
          onClose: () => () => {},
          close: async () => {},
        }),
      },
      25,
      1,
    );
    const server = (
      await reg.addServer({ name: "github", config: stdioConfig, enabled: true })
    )._unsafeUnwrap();
    await reg.approveServer(server.id);
    await reg.approveTool(server.id, "x");
    const [tool] = await reg.resolveTools({ profile: { toolSet: ["mcp__*"], private: false } });
    const calling = expectDefined(tool, "tool").handler({}, mock<Service>(), toolCallContext("k"));
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledOnce());

    expect((await reg.approveServer(server.id))._unsafeUnwrapErr()).toMatchObject({
      code: "connection_failed",
      reason: expect.stringContaining("all 1 sessions"),
    });
    answer.resolve(ok({ content: [] }));
    await calling;
    await reg.stop();
  });
});

describe("McpRegistryImpl.addServer", () => {
  it("answers a taken name with name_taken", async () => {
    const reg = makeRegistry(makeRunner({}));
    const spec = { name: "github", config: stdioConfig, enabled: true };
    expect((await reg.addServer(spec)).isOk()).toBe(true);

    expect(await reg.addServer(spec)).toEqual(err({ code: "name_taken", name: "github" }));
    await reg.stop();
  });

  it("answers a malformed name with invalid_name, writing nothing", async () => {
    const reg = makeRegistry(makeRunner({}));
    const added = await reg.addServer({ name: "foo__bar", config: stdioConfig, enabled: true });

    expect(added._unsafeUnwrapErr()).toMatchObject({ code: "invalid_name", name: "foo__bar" });
    expect(await reg.listServers()).toEqual([]);
    await reg.stop();
  });
});

describe("McpRegistryImpl.removeServer", () => {
  it("evicts the pool entry and deletes the row", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, { name: "github", config: stdioConfig, enabled: true }),
    );
    const reg = makeRegistry(
      makeRunner({
        github: [{ name: "x", description: "d", inputSchema: { type: "object" } }],
      }),
    );
    await reg.approveServer(server.id);
    await reg.removeServer(server.id);
    expect(await tx((trx) => store.getServerById(trx, server.id))).toBeUndefined();
    await reg.stop();
  });

  it("closes the connection of a connect in flight before returning", async () => {
    const server = await tx((trx) =>
      store.addServer(trx, { name: "github", config: stdioConfig, enabled: true }),
    );
    const spawned = Promise.withResolvers<McpConnection>();
    const spawn = vi.fn<Runner["spawn"]>(() => spawned.promise);
    const close = vi.fn(async () => {});
    const reg = makeRegistry({ spawn });
    const approving = reg.approveServer(server.id);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());

    const removing = reg.removeServer(server.id);
    await vi.waitFor(async () =>
      expect(await tx((trx) => store.getServerById(trx, server.id))).toBeUndefined(),
    );
    await new Promise((resolve) => setImmediate(resolve));
    spawned.resolve({
      callTool: vi.fn(),
      listTools: vi.fn(async () => []),
      onToolsChanged: vi.fn(() => () => {}),
      onClose: vi.fn(() => () => {}),
      close,
    });
    await removing;
    expect(close).toHaveBeenCalledOnce();
    expect(await approving).toEqual(err({ code: "server_not_found", serverId: server.id }));
    await reg.stop();
  });
});
