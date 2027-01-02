import { err, ok, type Result } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import type { Question } from "../../../../agent/question.js";
import { mkCtx, transportWith } from "../../../../test/telegram/command-fixtures.js";
import type { TransportError } from "../../../transport-error.js";
import { handleMcp } from "./mcp.js";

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
        approveTool: vi.fn(),
        rejectTool: vi.fn(),
      },
    });
    const ctx = mkCtx("approve github");
    await handleMcp(transport, ctx);
    expect(approveServer).toHaveBeenCalledWith("1", "id-github");
  });

  async function approveTool(approval: Result<Question | null, TransportError>) {
    const approve = vi.fn().mockResolvedValue(approval);
    const listServers = vi.fn().mockResolvedValue(ok([mcpServerStatus({ name: "github" })]));
    const ctx = mkCtx("approve github create_pr");
    await handleMcp(transportWith({ mcp: { listServers, approveTool: approve } }), ctx);
    return { approve, reply: ctx.reply };
  }

  it("approve <name> <tool> approves the tool", async () => {
    const { approve, reply } = await approveTool(ok(null));
    expect(approve).toHaveBeenCalledExactlyOnceWith("1", "id-github", "create_pr");
    expect(reply).toHaveBeenCalledWith(expect.stringMatching(/Tool "github\.create_pr" approved/));
  });

  it("approve <name> <tool> shows a changed tool's question whole, its button last", async () => {
    const text = `${"x".repeat(9_000)}END`;
    const { reply } = await approveTool(ok({ text, buttons: [{ label: "Yes", code: "mcp:1" }] }));

    expect(reply.mock.calls.map(([part]) => part).join("")).toBe(text);
    expect(reply.mock.calls.map(([, options]) => options?.reply_markup)).toEqual([
      undefined,
      undefined,
      { inline_keyboard: [[{ text: "Yes", callback_data: "mcp:1" }]] },
    ]);
  });

  it("approve <name> <tool> says where to approve a change too long to ask about", async () => {
    const { reply } = await approveTool(
      err({ code: "mcp_tool_change_too_long", serverName: "github", toolName: "create_pr" }),
    );
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\ncogmo mcp approve github create_pr$/),
    );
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

  it("approve <name> <typo> says there is no such tool", async () => {
    const { reply } = await approveTool(
      err({ code: "mcp_tool_not_found", serverId: "id-github", toolName: "create_pr" }),
    );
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
