/**
 * `Transport.mcp.*` — admin surface for MCP servers, used by the `/mcp`
 * command in the Telegram adapter and (in principle) any other channel.
 * Identity gating, error mapping (Zod parse, the registry's addServer and
 * approveServer errors, mcp_tool_not_found),
 * and the `mcp_disabled` short-circuit are the meaningful contracts. The
 * `McpRegistry` is mocked because the test is about the transport-layer
 * branches, not the registry's own behaviour (covered in `mcp/registry.test.ts`).
 */

import { err, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { McpServer, McpServerConfig, McpServerStatus, McpToolPin } from "../../mcp/config.js";
import type { McpRegistry } from "../../mcp/registry.js";
import { mockTransportStore } from "../../test/factories.js";
import type { TransportStore } from "../store/index.js";
import type { TransportError } from "../transport-error.js";
import { createMcp, type McpNamespace } from "./mcp.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const KNOWN_HANDLE = "tg-987";
const UNKNOWN_HANDLE = "tg-impostor";
/** Another person the channel admits, as a user of their own. */
const OTHER_HANDLE = "tg-other";
const USER_ID = "019d0000-0000-7000-8000-000000000001";

function makeTransportStore(): TransportStore {
  const ts = mockTransportStore();
  const users: Record<string, string> = { [KNOWN_HANDLE]: USER_ID, [OTHER_HANDLE]: "user-other" };
  vi.mocked(ts.resolveUser).mockImplementation(async (_tx, _channelId, handle) => {
    const userId = users[handle];
    return userId === undefined ? undefined : { userId };
  });
  vi.mocked(ts.resolveIdentity).mockImplementation(async (_tx, _channelId, handle) => {
    const userId = users[handle];
    return userId === undefined ? undefined : { identityId: `identity-${handle}`, userId };
  });
  return ts;
}

function makeMcp(opts: { registry?: McpRegistry; transportStore?: TransportStore }) {
  return createMcp({
    channelId: "ch-1",
    defaultUserId: USER_ID,
    runInTx: fakeRunInTx,
    transportStore: opts.transportStore ?? makeTransportStore(),
    mcpRegistry: opts.registry,
  });
}

describe("another user the channel admits", () => {
  it.each<[string, (mcp: McpNamespace) => Promise<Result<unknown, TransportError>>]>([
    ["approve a server", (m) => m.approveServer(OTHER_HANDLE, "server-1")],
    [
      "approve a tool",
      (m) => m.approveTool(OTHER_HANDLE, { pinId: "pin-1", revision: "r" }, () => true),
    ],
    ["reject a tool", (m) => m.rejectTool(OTHER_HANDLE, "server-1", "search")],
  ])("can't %s: only the installation's owner decides", async (_what, decide) => {
    const registry = mock<McpRegistry>();

    const result = await decide(makeMcp({ registry }));

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "access_denied",
      reason: "only the owner of this installation can decide this",
    });
    expect(registry.approveServer).not.toHaveBeenCalled();
    expect(registry.approveTool).not.toHaveBeenCalled();
    expect(registry.rejectTool).not.toHaveBeenCalled();
  });

  it("still lists the servers", async () => {
    const registry = mock<McpRegistry>();
    registry.listServers.mockResolvedValue([]);
    expect((await makeMcp({ registry }).listServers(OTHER_HANDLE)).isOk()).toBe(true);
  });
});

const VALID_STDIO_CONFIG: McpServerConfig = {
  transport: "stdio",
  command: "node",
  args: ["server.js"],
  env: {},
};

function makeMcpServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    id: "019d0000-0000-7000-8000-000000000050",
    name: "github",
    config: VALID_STDIO_CONFIG,
    enabled: true,
    approvalStatus: "pending",
    private: false,
    trusted: false,
    lastConnectedAt: null,
    lastError: null,
    createdAt: new Date("2026-05-01T00:00:00Z"),
    ...overrides,
  };
}

function makeMcpServerStatus(overrides: Partial<McpServerStatus> = {}): McpServerStatus {
  return {
    ...makeMcpServer(),
    toolCount: 0,
    approvedToolCount: 0,
    changedTools: [],
    ...overrides,
  };
}

describe("Transport.mcp.toolBudget", () => {
  it("returns the registry's configured budget", () => {
    const registry = mock<McpRegistry>();
    registry.toolBudget.mockReturnValue(50);
    const mcp = makeMcp({ registry });

    expect(mcp.toolBudget()).toBe(50);
  });

  it("returns 0 when no registry is wired (mcp_disabled deployment)", () => {
    const mcp = makeMcp({});
    expect(mcp.toolBudget()).toBe(0);
  });
});

describe("Transport.mcp.addServer", () => {
  it("happy path: identity ok, Zod parse ok, registry returns server", async () => {
    const registry = mock<McpRegistry>();
    const server = makeMcpServer();
    registry.addServer.mockResolvedValue(ok(server));
    const mcp = makeMcp({ registry });

    const result = await mcp.addServer(KNOWN_HANDLE, {
      name: "github",
      config: VALID_STDIO_CONFIG,
      enabled: true,
    });

    expect(result._unsafeUnwrap()).toEqual(server);
    expect(registry.addServer).toHaveBeenCalledWith({
      name: "github",
      config: VALID_STDIO_CONFIG,
      enabled: true,
    });
  });

  it("identity check fires BEFORE the mcp_disabled probe (no info leak)", async () => {
    // An impostor on a deployment without MCP wiring must not learn whether
    // MCP is configured. Order matters: identity must reject first.
    const mcp = makeMcp({});
    const result = await mcp.addServer(UNKNOWN_HANDLE, {
      name: "github",
      config: VALID_STDIO_CONFIG,
      enabled: true,
    });
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
  });

  it("returns mcp_disabled when known caller, no registry", async () => {
    const mcp = makeMcp({});
    const result = await mcp.addServer(KNOWN_HANDLE, {
      name: "github",
      config: VALID_STDIO_CONFIG,
      enabled: true,
    });
    expect(result._unsafeUnwrapErr()).toEqual({ code: "mcp_disabled" });
  });

  it("returns mcp_invalid_config with joined Zod issues when the config blob is malformed", async () => {
    const registry = mock<McpRegistry>();
    const mcp = makeMcp({ registry });

    // Drive a real Zod failure — missing `command` on stdio.
    const result = await mcp.addServer(KNOWN_HANDLE, {
      name: "broken",
      config: { transport: "stdio", args: [], env: {} },
      enabled: true,
    });

    const e = result._unsafeUnwrapErr();
    expect(e.code).toBe("mcp_invalid_config");
    if (e.code === "mcp_invalid_config") {
      expect(e.reason.length).toBeGreaterThan(0);
      // reason is `"<path>: <message>; <path>: <message>"`
      expect(e.reason).toMatch(/:/);
    }
    expect(registry.addServer).not.toHaveBeenCalled();
  });

  it("maps name_taken → mcp_server_name_taken", async () => {
    const registry = mock<McpRegistry>();
    registry.addServer.mockResolvedValue(err({ code: "name_taken", name: "github" }));
    const mcp = makeMcp({ registry });

    const result = await mcp.addServer(KNOWN_HANDLE, {
      name: "github",
      config: VALID_STDIO_CONFIG,
      enabled: true,
    });

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "mcp_server_name_taken",
      name: "github",
    });
  });

  it("maps invalid_name → mcp_invalid_config with its reason", async () => {
    const registry = mock<McpRegistry>();
    registry.addServer.mockResolvedValue(
      err({
        code: "invalid_name",
        name: "bad_name",
        reason: "server name cannot contain underscores",
      }),
    );
    const mcp = makeMcp({ registry });

    const result = await mcp.addServer(KNOWN_HANDLE, {
      name: "bad_name",
      config: VALID_STDIO_CONFIG,
      enabled: true,
    });

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "mcp_invalid_config",
      reason: "server name cannot contain underscores",
    });
  });

  it("rethrows other registry errors — Result wraps domain failures only", async () => {
    const registry = mock<McpRegistry>();
    registry.addServer.mockRejectedValue(new Error("connection refused"));
    const mcp = makeMcp({ registry });

    await expect(
      mcp.addServer(KNOWN_HANDLE, {
        name: "github",
        config: VALID_STDIO_CONFIG,
        enabled: true,
      }),
    ).rejects.toThrow(/connection refused/);
  });
});

describe("Transport.mcp.removeServer", () => {
  it("happy path → ok(undefined)", async () => {
    const registry = mock<McpRegistry>();
    registry.removeServer.mockResolvedValue(undefined);
    const mcp = makeMcp({ registry });

    const result = await mcp.removeServer(KNOWN_HANDLE, "server-1");

    expect(result._unsafeUnwrap()).toBe(undefined);
    expect(registry.removeServer).toHaveBeenCalledWith("server-1");
  });

  it("rejects unknown caller", async () => {
    const registry = mock<McpRegistry>();
    const mcp = makeMcp({ registry });
    const result = await mcp.removeServer(UNKNOWN_HANDLE, "server-1");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(registry.removeServer).not.toHaveBeenCalled();
  });

  it("returns mcp_disabled when registry is unwired", async () => {
    const mcp = makeMcp({});
    const result = await mcp.removeServer(KNOWN_HANDLE, "server-1");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "mcp_disabled" });
  });
});

describe("Transport.mcp.listServers", () => {
  it("happy path → ok with server statuses", async () => {
    const registry = mock<McpRegistry>();
    const status = makeMcpServerStatus();
    registry.listServers.mockResolvedValue([status]);
    const mcp = makeMcp({ registry });

    const result = await mcp.listServers(KNOWN_HANDLE);

    expect(result._unsafeUnwrap()).toEqual([status]);
  });

  it("rejects unknown caller", async () => {
    const mcp = makeMcp({ registry: mock<McpRegistry>() });
    const result = await mcp.listServers(UNKNOWN_HANDLE);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
  });

  it("returns mcp_disabled when registry is unwired", async () => {
    const mcp = makeMcp({});
    const result = await mcp.listServers(KNOWN_HANDLE);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "mcp_disabled" });
  });
});

describe("Transport.mcp.approveServer", () => {
  it("happy path → ok(undefined)", async () => {
    const registry = mock<McpRegistry>();
    registry.approveServer.mockResolvedValue(ok(undefined));
    const mcp = makeMcp({ registry });

    const result = await mcp.approveServer(KNOWN_HANDLE, "server-1");

    expect(result._unsafeUnwrap()).toBe(undefined);
  });

  it("maps server_not_found → mcp_server_not_found", async () => {
    const registry = mock<McpRegistry>();
    registry.approveServer.mockResolvedValue(
      err({ code: "server_not_found", serverId: "server-ghost" }),
    );
    const mcp = makeMcp({ registry });

    const result = await mcp.approveServer(KNOWN_HANDLE, "server-ghost");

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "mcp_server_not_found",
      serverId: "server-ghost",
    });
  });

  it("maps connection_failed → mcp_connection_failed with its reason", async () => {
    const registry = mock<McpRegistry>();
    registry.approveServer.mockResolvedValue(
      err({ code: "connection_failed", serverId: "server-1", reason: "ECONNREFUSED at 127.0.0.1" }),
    );
    const mcp = makeMcp({ registry });

    const result = await mcp.approveServer(KNOWN_HANDLE, "server-1");

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "mcp_connection_failed",
      serverId: "server-1",
      reason: "ECONNREFUSED at 127.0.0.1",
    });
  });

  it("maps a stdio server that isn't trusted", async () => {
    const registry = mock<McpRegistry>();
    registry.approveServer.mockResolvedValue(err({ code: "untrusted_stdio", name: "local" }));
    const result = await makeMcp({ registry }).approveServer(KNOWN_HANDLE, "server-1");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "mcp_untrusted_stdio", name: "local" });
  });

  it("rejects unknown caller before any registry call", async () => {
    const registry = mock<McpRegistry>();
    const mcp = makeMcp({ registry });
    const result = await mcp.approveServer(UNKNOWN_HANDLE, "server-1");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(registry.approveServer).not.toHaveBeenCalled();
  });

  it("returns mcp_disabled when registry is unwired", async () => {
    const mcp = makeMcp({});
    const result = await mcp.approveServer(KNOWN_HANDLE, "server-1");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "mcp_disabled" });
  });
});

describe("Transport.mcp.getTool", () => {
  it("returns the pin", async () => {
    const registry = mock<McpRegistry>();
    const pin = mock<McpToolPin>();
    registry.getTool.mockResolvedValue(pin);

    const result = await makeMcp({ registry }).getTool(KNOWN_HANDLE, "server-1", "read_file");

    expect(result._unsafeUnwrap()).toBe(pin);
    expect(registry.getTool).toHaveBeenCalledWith("server-1", "read_file");
  });

  it("answers mcp_tool_not_found for a name no pin has", async () => {
    const registry = mock<McpRegistry>();
    registry.getTool.mockResolvedValue(undefined);

    const result = await makeMcp({ registry }).getTool(KNOWN_HANDLE, "server-1", "typo");

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "mcp_tool_not_found",
      serverId: "server-1",
      toolName: "typo",
    });
  });

  it("rejects an unknown caller, and says when MCP isn't wired", async () => {
    const unknown = await makeMcp({ registry: mock<McpRegistry>() }).getTool(
      UNKNOWN_HANDLE,
      "server-1",
      "x",
    );
    expect(unknown._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    const unwired = await makeMcp({}).getTool(KNOWN_HANDLE, "server-1", "x");
    expect(unwired._unsafeUnwrapErr()).toEqual({ code: "mcp_disabled" });
  });
});

describe("Transport.mcp.approveTool", () => {
  const TOOL = { pinId: "pin-1", revision: "abc" };
  const shownWhole = () => true;

  it("approves the definition it names", async () => {
    const registry = mock<McpRegistry>();
    registry.approveTool.mockResolvedValue({ kind: "approved", toolName: "read_file" });

    const result = await makeMcp({ registry }).approveTool(KNOWN_HANDLE, TOOL, shownWhole);

    expect(result._unsafeUnwrap()).toEqual({ toolName: "read_file" });
    expect(registry.approveTool).toHaveBeenCalledWith(TOOL, shownWhole);
  });

  it.each([
    [
      { kind: "stale" as const, toolName: "read_file" },
      { code: "mcp_tool_changed", toolName: "read_file" },
    ],
    [{ kind: "not_found" as const }, { code: "mcp_tool_removed" }],
    [
      { kind: "too_long" as const, serverName: "github", toolName: "read_file" },
      { code: "mcp_tool_change_too_long", serverName: "github", toolName: "read_file" },
    ],
  ])("maps %o to its error", async (approval, error) => {
    const registry = mock<McpRegistry>();
    registry.approveTool.mockResolvedValue(approval);
    const result = await makeMcp({ registry }).approveTool(KNOWN_HANDLE, TOOL, shownWhole);
    expect(result._unsafeUnwrapErr()).toEqual(error);
  });

  it("rejects unknown caller", async () => {
    const registry = mock<McpRegistry>();
    const result = await makeMcp({ registry }).approveTool(UNKNOWN_HANDLE, TOOL, shownWhole);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(registry.approveTool).not.toHaveBeenCalled();
  });

  it("returns mcp_disabled when registry is unwired", async () => {
    const result = await makeMcp({}).approveTool(KNOWN_HANDLE, TOOL, shownWhole);
    expect(result._unsafeUnwrapErr()).toEqual({ code: "mcp_disabled" });
  });
});

describe("Transport.mcp.rejectTool", () => {
  it("happy path → ok(undefined)", async () => {
    const registry = mock<McpRegistry>();
    registry.rejectTool.mockResolvedValue(true);
    const mcp = makeMcp({ registry });

    const result = await mcp.rejectTool(KNOWN_HANDLE, "server-1", "write_file");

    expect(result._unsafeUnwrap()).toBe(undefined);
    expect(registry.rejectTool).toHaveBeenCalledWith("server-1", "write_file");
  });

  it("returns mcp_tool_not_found when registry returns false", async () => {
    const registry = mock<McpRegistry>();
    registry.rejectTool.mockResolvedValue(false);
    const mcp = makeMcp({ registry });

    const result = await mcp.rejectTool(KNOWN_HANDLE, "server-1", "no_such_tool");

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "mcp_tool_not_found",
      serverId: "server-1",
      toolName: "no_such_tool",
    });
  });

  it("rejects unknown caller", async () => {
    const mcp = makeMcp({ registry: mock<McpRegistry>() });
    const result = await mcp.rejectTool(UNKNOWN_HANDLE, "server-1", "write_file");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
  });
});
