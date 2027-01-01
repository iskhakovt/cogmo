import { err, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import type { McpToolPin } from "../../../../mcp/config.js";
import { parseMcpToolTap } from "../../../../mcp/tool-keyboard.js";
import { expectDefined } from "../../../../test/assertions.js";
import { mkCtx, transportWith } from "../../../../test/telegram/command-fixtures.js";
import type { TransportError } from "../../../transport-error.js";
import { handleMcp, showsToolChangeWhole } from "./mcp.js";

describe("handleMcp", () => {
  function mcpServerStatus(overrides: {
    name: string;
    approvalStatus?: "pending" | "approved" | "needs_reapproval";
    toolCount?: number;
    approvedToolCount?: number;
    enabled?: boolean;
    private?: boolean;
    trusted?: boolean;
    changedTools?: ReadonlyArray<string>;
    lastError?: string | null;
  }) {
    return {
      id: `id-${overrides.name}`,
      name: overrides.name,
      config: {
        transport: "stdio" as const,
        command: "npx",
        args: [],
        env: {},
      },
      enabled: overrides.enabled ?? true,
      private: overrides.private ?? false,
      trusted: overrides.trusted ?? false,
      approvalStatus: overrides.approvalStatus ?? "pending",
      lastConnectedAt: null,
      lastError: overrides.lastError ?? null,
      createdAt: new Date(),
      toolCount: overrides.toolCount ?? 0,
      approvedToolCount: overrides.approvedToolCount ?? 0,
      changedTools: overrides.changedTools ?? [],
    };
  }

  it("replies with usage when called with no args", async () => {
    const ctx = mkCtx();
    await handleMcp(transportWith(), ctx);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringMatching(/Usage: \/mcp/));
  });

  it("list with no servers prompts to add one", async () => {
    const transport = transportWith({
      mcp: {
        toolBudget: vi.fn().mockReturnValue(25),
        addServer: vi.fn(),
        removeServer: vi.fn(),
        listServers: vi.fn().mockResolvedValue(ok([])),
        approveServer: vi.fn(),
        getTool: vi.fn(),
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });
    const ctx = mkCtx("list");
    await handleMcp(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringMatching(/No MCP servers configured/));
  });

  it("list renders status, transport, and approved/total counts", async () => {
    const transport = transportWith({
      mcp: {
        toolBudget: vi.fn().mockReturnValue(25),
        addServer: vi.fn(),
        removeServer: vi.fn(),
        listServers: vi.fn().mockResolvedValue(
          ok([
            mcpServerStatus({
              name: "github",
              approvalStatus: "approved",
              toolCount: 5,
              approvedToolCount: 3,
            }),
            mcpServerStatus({ name: "mail", approvalStatus: "approved", private: true }),
            mcpServerStatus({
              name: "linear",
              approvalStatus: "pending",
              toolCount: 0,
              approvedToolCount: 0,
              enabled: false,
            }),
          ]),
        ),
        approveServer: vi.fn(),
        getTool: vi.fn(),
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });
    const ctx = mkCtx("list");
    await handleMcp(transport, ctx);
    const reply = (ctx.reply.mock.calls[0]?.[0] ?? "") as string;
    expect(reply).toMatch(/github \[stdio\] — approved, 3\/5 tools approved/);
    expect(reply).toMatch(/mail \[stdio\] — approved, .* approved \(private\)/);
    expect(reply).toMatch(/linear \[stdio\] — pending, 0\/0 tools approved \(disabled\)/);
  });

  it("add parses trailing JSON config", async () => {
    const addServer = vi.fn().mockResolvedValue(
      ok({
        id: "id-1",
        name: "github",
        approvalStatus: "pending",
        config: { transport: "http", url: "https://github.example/mcp", headers: {} },
      }),
    );
    const transport = transportWith({
      mcp: {
        toolBudget: vi.fn().mockReturnValue(25),
        addServer,
        removeServer: vi.fn(),
        listServers: vi.fn(),
        approveServer: vi.fn(),
        getTool: vi.fn(),
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });
    const ctx = mkCtx(
      'add github {"transport":"stdio","command":"npx","args":["-y","@modelcontextprotocol/server-github"],"env":{}}',
    );
    await handleMcp(transport, ctx);
    expect(addServer).toHaveBeenCalledWith(
      "1",
      expect.objectContaining({ name: "github", enabled: true }),
    );
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringMatching(/added \(status: pending\)/));
  });

  it("add rejects malformed JSON with a precise error", async () => {
    const transport = transportWith();
    const ctx = mkCtx("add github {not json}");
    await handleMcp(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringMatching(/Invalid JSON/));
  });

  it("approve <name> calls approveServer with the resolved id", async () => {
    const approveServer = vi.fn().mockResolvedValue(ok(undefined));
    const transport = transportWith({
      mcp: {
        toolBudget: vi.fn().mockReturnValue(25),
        addServer: vi.fn(),
        removeServer: vi.fn(),
        listServers: vi.fn().mockResolvedValue(ok([mcpServerStatus({ name: "github" })])),
        approveServer,
        getTool: vi.fn(),
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });
    const ctx = mkCtx("approve github");
    await handleMcp(transport, ctx);
    expect(approveServer).toHaveBeenCalledWith("1", "id-github");
  });

  function pinned(overrides: Partial<McpToolPin>): McpToolPin {
    return {
      id: "019d0000-0000-7000-8000-000000000060",
      serverId: "id-github",
      toolName: "create_pr",
      schemaHash: "ab".repeat(32),
      schemaSnapshot: { description: "Open a PR", inputSchema: {} },
      approvalStatus: "pending",
      approvedSnapshot: null,
      createdAt: new Date(0),
      ...overrides,
    };
  }

  async function approveTool(tool: Result<McpToolPin, TransportError>, server = "github") {
    const approve = vi.fn().mockResolvedValue(ok({ toolName: "create_pr" }));
    const getTool = vi.fn().mockResolvedValue(tool);
    const listServers = vi.fn().mockResolvedValue(ok([mcpServerStatus({ name: server })]));
    const ctx = mkCtx(`approve ${server} create_pr`);
    await handleMcp(transportWith({ mcp: { listServers, getTool, approveTool: approve } }), ctx);
    return { approve, reply: ctx.reply };
  }

  it("approve <name> <tool> approves the definition it read", async () => {
    const { approve, reply } = await approveTool(ok(pinned({})));
    expect(approve).toHaveBeenCalledWith(
      "1",
      { pinId: pinned({}).id, revision: pinned({}).schemaHash },
      showsToolChangeWhole,
    );
    expect(reply).toHaveBeenCalledWith(expect.stringMatching(/Tool "github\.create_pr" approved/));
  });

  it("approve <name> <tool> only shows what changed in a tool approved before", async () => {
    const { approve, reply } = await approveTool(
      ok(pinned({ approvedSnapshot: { description: "Open a pull request", inputSchema: {} } })),
    );

    expect(approve).not.toHaveBeenCalled();
    const [text, options] = expectDefined(reply.mock.calls[0], "reply");
    expect(text).toContain('was: "Open a pull request"\n  now: "Open a PR"');
    const data = options.reply_markup.inline_keyboard[0][0].callback_data;
    expect(parseMcpToolTap(data)).toEqual({ pinId: pinned({}).id, revision: "ab".repeat(20) });
  });

  it("approve <name> <tool> approves at once what is as it was approved before", async () => {
    const { approve } = await approveTool(
      ok(pinned({ approvalStatus: "rejected", approvedSnapshot: pinned({}).schemaSnapshot })),
    );
    expect(approve).toHaveBeenCalledOnce();
  });

  it("pending lists more changed tools than one message holds", async () => {
    const changedTools = Array.from({ length: 120 }, (_, i) => `${"x".repeat(50)}_${i}`);
    const server = mcpServerStatus({ name: "github", toolCount: 120, changedTools });
    const ctx = mkCtx("pending");
    await handleMcp(
      transportWith({ mcp: { listServers: vi.fn().mockResolvedValue(ok([server])) } }),
      ctx,
    );
    const sent = ctx.reply.mock.calls.map(([text]) => String(text));
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.every((text) => text.length <= 4096)).toBe(true);
    expect(sent.join("")).toContain("_119");
  });

  it.each([
    ["an unapproved tool", null, true],
    ["a change of five messages", "x".repeat(15_000), true],
    ["a change of more", "x".repeat(50_000), false],
  ])("offers and allows the same: %s", async (_what, description, whole) => {
    const tool = pinned(
      description === null
        ? {}
        : {
            schemaSnapshot: { description, inputSchema: {} },
            approvedSnapshot: { description: "short", inputSchema: {} },
          },
    );
    expect(showsToolChangeWhole("github", tool)).toBe(whole);
    if (description === null) return;
    const { reply } = await approveTool(ok(tool));
    expect(reply.mock.calls.some(([, options]) => options !== undefined)).toBe(whole);
  });

  it("shows a long change whole, with the button under its last part", async () => {
    const description = `${"x".repeat(9_000)}END`;
    const { reply } = await approveTool(
      ok(
        pinned({
          schemaSnapshot: { description, inputSchema: {} },
          approvedSnapshot: { description: "short", inputSchema: {} },
        }),
      ),
    );
    const sent = reply.mock.calls.map(([text]) => String(text));
    expect(sent.every((text) => text.length <= 4096)).toBe(true);
    expect(sent.join("").replaceAll("\n", "")).toContain(description);
    expect(reply.mock.calls.map(([, options]) => options !== undefined)).toEqual(
      sent.map((_, i) => i === sent.length - 1),
    );
  });

  it.each([
    ["github", "report$year", "\ncogmo mcp approve -- github 'report$year'"],
    ["github", "'".repeat(1_018), "on the server, `cogmo mcp approve` takes it."],
    ["a".repeat(3_900), "create_pr", "on the server, `cogmo mcp approve` takes it."],
  ])(
    "names the server's command for a change too long to show: %.12s %.12s",
    async (server, toolName, ending) => {
      const { reply } = await approveTool(
        ok(
          pinned({
            toolName,
            schemaSnapshot: { description: "x".repeat(50_000), inputSchema: {} },
            approvedSnapshot: { description: "short", inputSchema: {} },
          }),
        ),
        server,
      );
      const sent = reply.mock.calls.map(([text]) => String(text));
      expect(sent).toEqual([expect.stringMatching(/can't be approved here/)]);
      expect(sent[0]?.endsWith(ending)).toBe(true);
      expect(sent.every((text) => text.length <= 4096)).toBe(true);
      expect(reply.mock.calls.every(([, options]) => options === undefined)).toBe(true);
    },
  );

  it("approve <name> <typo> says there is no such tool", async () => {
    const { approve, reply } = await approveTool(
      err({ code: "mcp_tool_not_found", serverId: "id-github", toolName: "create_pr" }),
    );
    expect(approve).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith(
      expect.stringMatching(/Tool "create_pr" not found on server/),
    );
  });

  it("confirms a server whose name repeats past one message", async () => {
    const name = "a".repeat(1_100);
    const ctx = mkCtx(`add ${name} {"transport":"stdio","command":"x"}`);
    const addServer = vi.fn().mockResolvedValue(ok(mcpServerStatus({ name })));
    await handleMcp(transportWith({ mcp: { addServer } }), ctx);
    const sent = ctx.reply.mock.calls.map(([text]) => String(text));
    expect(sent.every((text) => text.length <= 4096)).toBe(true);
    expect(sent.join("")).toContain(`Then run /mcp approve ${name}.`);
  });

  it("list and add say that a stdio server must be trusted first", async () => {
    const servers = [
      mcpServerStatus({ name: "local" }),
      mcpServerStatus({ name: "known", trusted: true }),
    ];
    const list = mkCtx("list");
    await handleMcp(
      transportWith({ mcp: { listServers: vi.fn().mockResolvedValue(ok(servers)) } }),
      list,
    );
    const listed = String(list.reply.mock.calls[0]?.[0]);
    expect(listed).toContain("cogmo mcp trust local");
    expect(listed).not.toContain("cogmo mcp trust known");

    const add = mkCtx('add local {"transport":"stdio","command":"x","args":[],"env":{}}');
    await handleMcp(
      transportWith({ mcp: { addServer: vi.fn().mockResolvedValue(ok(servers[0])) } }),
      add,
    );
    expect(add.reply).toHaveBeenCalledWith(expect.stringContaining("cogmo mcp trust local"));
  });

  it("pending names the tools that changed", async () => {
    const server = mcpServerStatus({
      name: "github",
      approvalStatus: "approved",
      toolCount: 2,
      approvedToolCount: 1,
      changedTools: ["create_pr"],
    });
    const ctx = mkCtx("pending");
    await handleMcp(
      transportWith({ mcp: { listServers: vi.fn().mockResolvedValue(ok([server])) } }),
      ctx,
    );
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("approved: create_pr"));
  });

  it("reject requires both name and tool", async () => {
    const ctx = mkCtx("reject github");
    await handleMcp(transportWith(), ctx);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringMatching(/Usage: \/mcp/));
  });

  it("remove resolves the name to the server id and calls removeServer", async () => {
    const removeServer = vi.fn().mockResolvedValue(ok(undefined));
    const transport = transportWith({
      mcp: {
        toolBudget: vi.fn().mockReturnValue(25),
        addServer: vi.fn(),
        removeServer,
        listServers: vi.fn().mockResolvedValue(ok([mcpServerStatus({ name: "github" })])),
        approveServer: vi.fn(),
        getTool: vi.fn(),
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });
    const ctx = mkCtx("remove github");
    await handleMcp(transport, ctx);
    expect(removeServer).toHaveBeenCalledWith("1", "id-github");
  });

  it("pending lists only servers with unapproved state", async () => {
    const transport = transportWith({
      mcp: {
        toolBudget: vi.fn().mockReturnValue(25),
        addServer: vi.fn(),
        removeServer: vi.fn(),
        listServers: vi.fn().mockResolvedValue(
          ok([
            mcpServerStatus({
              name: "approved-fully",
              approvalStatus: "approved",
              toolCount: 2,
              approvedToolCount: 2,
            }),
            mcpServerStatus({
              name: "needs-tools",
              approvalStatus: "approved",
              toolCount: 3,
              approvedToolCount: 1,
            }),
            mcpServerStatus({ name: "pending-server", approvalStatus: "pending" }),
          ]),
        ),
        approveServer: vi.fn(),
        getTool: vi.fn(),
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });
    const ctx = mkCtx("pending");
    await handleMcp(transport, ctx);
    const reply = (ctx.reply.mock.calls[0]?.[0] ?? "") as string;
    expect(reply).toMatch(/needs-tools.*\(2 tools pending\)/);
    expect(reply).toMatch(/pending-server.*server status: pending/);
    expect(reply).not.toMatch(/approved-fully/);
  });

  it("maps mcp_disabled to a friendly message", async () => {
    const transport = transportWith({
      mcp: {
        toolBudget: vi.fn().mockReturnValue(25),
        addServer: vi.fn(),
        removeServer: vi.fn(),
        listServers: vi.fn().mockResolvedValue(err({ code: "mcp_disabled" as const })),
        approveServer: vi.fn(),
        getTool: vi.fn(),
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });
    const ctx = mkCtx("list");
    await handleMcp(transport, ctx);
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.stringMatching(/MCP integrations are unavailable/),
    );
  });
});
