import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { externalContent } from "../agent/envelope.js";
import type { Service } from "../agent/service.js";
import { toolCallContext } from "../test/factories.js";
import { mcpDescriptorToToolSpec } from "./adapter.js";
import type { McpConnectionPool } from "./client/pool.js";
import type { McpServer, McpToolDescriptor } from "./config.js";
import type { McpPoolError } from "./errors.js";

function makeServer(name = "github"): McpServer {
  return {
    id: "server-1",
    name,
    config: {
      transport: "stdio",
      command: "npx",
      args: ["@modelcontextprotocol/server-github"],
      env: {},
    },
    enabled: true,
    approvalStatus: "approved",
    private: false,
    lastConnectedAt: null,
    lastError: null,
    createdAt: new Date(),
  };
}

function makeDescriptor(name = "create_pr"): McpToolDescriptor {
  return {
    name,
    description: "Create a pull request",
    inputSchema: {
      type: "object",
      properties: { repo: { type: "string" } },
      required: ["repo"],
    },
  };
}

function makePool(callTool: (...args: unknown[]) => Promise<unknown>): McpConnectionPool {
  const conn = {
    callTool: vi.fn(callTool),
    listTools: vi.fn(),
    onToolsChanged: vi.fn(() => () => {}),
    onClose: vi.fn(() => () => {}),
    close: vi.fn(),
  };
  return {
    getConnection: vi.fn(async () => ok(conn)),
    // The adapter only uses getConnection — the rest are unused but typed.
  } as unknown as McpConnectionPool;
}

describe("mcpDescriptorToToolSpec", () => {
  it.each<[McpPoolError, string]>([
    [
      { code: "server_unhealthy", lastError: "HTTP 500: go away" },
      `MCP server is unhealthy: ${externalContent("HTTP 500: go away")}`,
    ],
    [
      { code: "connect_failed", error: new Error("HTTP 403: go away") },
      `could not connect to the MCP server: ${externalContent("HTTP 403: go away")}`,
    ],
    [{ code: "evicted" }, "MCP server was removed"],
  ])(
    "rejects the call with the pool's reason when it has no connection: %o",
    async (error, message) => {
      const pool = {
        getConnection: vi.fn(async () => err(error)),
      } as unknown as McpConnectionPool;
      const spec = mcpDescriptorToToolSpec({
        server: makeServer(),
        descriptor: makeDescriptor(),
        pool,
        timeoutMs: 30_000,
      });
      expect((await spec.handler({ repo: "x" }, {} as never))._unsafeUnwrapErr().message).toBe(
        message,
      );
    },
  );

  it("composes the canonical tool name", () => {
    const spec = mcpDescriptorToToolSpec({
      server: makeServer("github"),
      descriptor: makeDescriptor("create_pr"),
      pool: makePool(async () => ({ content: [] })),
      timeoutMs: 30_000,
    });
    expect(spec.name).toBe("mcp__github__create_pr");
  });

  it("forwards description verbatim and forces inputSchema.type to object", () => {
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool: makePool(async () => ({ content: [] })),
      timeoutMs: 30_000,
    });
    expect(spec.description).toBe("Create a pull request");
    expect(spec.inputSchema.type).toBe("object");
    expect(spec.inputSchema.properties).toEqual({ repo: { type: "string" } });
    expect(spec.inputSchema.required).toEqual(["repo"]);
  });

  it("runs a call at most once", () => {
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool: makePool(async () => ({ content: [] })),
      timeoutMs: 30_000,
    });
    // An MCP server's effect is unknown and the contract has no key slot.
    expect(spec.retry).toBe("once");
  });

  it("dispatches via the pool with the SDK-shaped timeout option", async () => {
    const callTool = vi.fn(async () => ({
      content: [{ type: "text", text: "PR opened" }],
    }));
    const pool = makePool(callTool);
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool,
      timeoutMs: 12_345,
    });

    const out = (await spec.handler({ repo: "iskhakovt/cogmo" }, {} as never))._unsafeUnwrap();
    expect(out).toBe(externalContent("PR opened"));
    expect(pool.getConnection).toHaveBeenCalledWith("server-1");
    expect(callTool).toHaveBeenCalledWith(
      "create_pr",
      { repo: "iskhakovt/cogmo" },
      { timeoutMs: 12_345 },
    );
  });

  it("passes the call's signal to the request beside the timeout", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool: makePool(callTool),
      timeoutMs: 12_345,
    });
    const ctx = toolCallContext("k");

    await spec.handler({ repo: "iskhakovt/cogmo" }, {} as never, ctx);

    expect(callTool).toHaveBeenCalledWith(
      "create_pr",
      { repo: "iskhakovt/cogmo" },
      { timeoutMs: 12_345, signal: ctx.signal },
    );
  });

  it("joins multiple text content blocks with newlines", async () => {
    const pool = makePool(async () => ({
      content: [
        { type: "text", text: "Line 1" },
        { type: "text", text: "Line 2" },
      ],
    }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool,
      timeoutMs: 30_000,
    });
    expect((await spec.handler({}, {} as never))._unsafeUnwrap()).toBe(
      externalContent("Line 1\nLine 2"),
    );
  });

  it("falls back to JSON-stringifying structuredContent when no text blocks", async () => {
    const pool = makePool(async () => ({
      content: [],
      structuredContent: { number: 42, opened: true },
    }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool,
      timeoutMs: 30_000,
    });
    expect((await spec.handler({}, {} as never))._unsafeUnwrap()).toBe(
      externalContent('{"number":42,"opened":true}'),
    );
  });

  it("envelopes non-text content as JSON", async () => {
    const content = [{ type: "resource_link", text: "Doc", uri: "https://example.com/doc" }];
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool: makePool(async () => ({ content })),
      timeoutMs: 30_000,
    });
    expect((await spec.handler({}, {} as never))._unsafeUnwrap()).toBe(
      externalContent(JSON.stringify(content)),
    );
  });

  it("rejects on isError so the agent loop answers with an is_error tool_result", async () => {
    const pool = makePool(async () => ({
      isError: true,
      content: [{ type: "text", text: "rate limit hit" }],
    }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool,
      timeoutMs: 30_000,
    });
    expect((await spec.handler({}, {} as never))._unsafeUnwrapErr().message).toBe(
      `the MCP tool reported an error: ${externalContent("rate limit hit")}`,
    );
  });

  it("rejects with a generic message when isError is set but content is empty", async () => {
    const pool = makePool(async () => ({ isError: true }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool,
      timeoutMs: 30_000,
    });
    expect((await spec.handler({}, {} as never))._unsafeUnwrapErr().message).toBe(
      "MCP tool reported isError without textual content",
    );
  });

  it.each([
    ["invalid params", ErrorCode.InvalidParams, "Invalid arguments for tool create_pr"],
    ["an unknown method", ErrorCode.MethodNotFound, "Method not found"],
    ["the per-call timeout", ErrorCode.RequestTimeout, "Request timed out"],
  ])("rejects a call the server refused with %s", async (_label, code, message) => {
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool: makePool(async () => {
        throw new McpError(code, message);
      }),
      timeoutMs: 30_000,
    });
    expect((await spec.handler({}, {} as never))._unsafeUnwrapErr().message).toBe(
      `the MCP call failed: ${externalContent(`MCP error ${code}: ${message}`)}`,
    );
  });

  it("throws the abort of a call cancelled in flight, which the SDK reports with the timeout's code", async () => {
    const controller = new AbortController();
    const reason = new Error("call cancelled");
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool: makePool(async () => {
        controller.abort(reason);
        throw new McpError(ErrorCode.RequestTimeout, String(reason));
      }),
      timeoutMs: 30_000,
    });

    await expect(
      spec.handler({}, mock<Service>(), toolCallContext("k", { signal: controller.signal })),
    ).rejects.toBe(reason);
  });

  it("throws a connection-level failure", async () => {
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool: makePool(async () => {
        throw new McpError(ErrorCode.ConnectionClosed, "Connection closed");
      }),
      timeoutMs: 30_000,
    });
    await expect(spec.handler({}, {} as never)).rejects.toThrow("Connection closed");
  });

  it("throws a server-side internal error", async () => {
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      descriptor: makeDescriptor(),
      pool: makePool(async () => {
        throw new McpError(ErrorCode.InternalError, "boom");
      }),
      timeoutMs: 30_000,
    });
    await expect(spec.handler({}, {} as never)).rejects.toThrow(
      `the MCP call failed: ${externalContent("MCP error -32603: boom")}`,
    );
  });
});
