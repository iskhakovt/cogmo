import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { externalContent } from "../agent/envelope.js";
import type { Service } from "../agent/service.js";
import { toolCallContext } from "../test/factories.js";
import { mcpDescriptorToToolSpec } from "./adapter.js";
import { pinnedTool } from "./approval.js";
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
    trusted: true,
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

function makePool(callTool: (...args: unknown[]) => Promise<unknown>, repeated?: boolean) {
  const conn = {
    callTool: vi.fn(async (...args: unknown[]) => ok(await callTool(...args))),
    listTools: vi.fn(),
    onToolsChanged: vi.fn(() => () => {}),
    onClose: vi.fn(() => () => {}),
    close: vi.fn(),
  };
  const pool = mock<McpConnectionPool>();
  pool.withSession.mockImplementation(async (_serverId, _key, use) =>
    use(conn, { repeated: repeated === true }),
  );
  return pool;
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
    [
      { code: "session_ended", error: new Error("go away") },
      `the MCP call failed: the server answered 404, as if it had ended the session, and again in a new session: ${externalContent("go away")}`,
    ],
    [{ code: "evicted" }, "MCP server was removed"],
    [
      { code: "at_capacity", maxSessions: 3 },
      "all 3 sessions Cogmo may have open with this MCP server are in use; try again shortly",
    ],
  ])(
    "rejects the call with the pool's reason when it has no connection: %o",
    async (error, message) => {
      const pool = mock<McpConnectionPool>();
      pool.withSession.mockResolvedValue(err(error));
      const spec = mcpDescriptorToToolSpec({
        server: makeServer(),
        pin: pinnedTool(makeDescriptor()),
        checkDefinition: async () => ok("approved"),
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
      pin: pinnedTool(makeDescriptor("create_pr")),
      checkDefinition: async () => ok("approved"),
      pool: makePool(async () => ({ content: [] })),
      timeoutMs: 30_000,
    });
    expect(spec.name).toBe("mcp__github__create_pr");
  });

  it("forwards description verbatim and forces inputSchema.type to object", () => {
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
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
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
      pool: makePool(async () => ({ content: [] })),
      timeoutMs: 30_000,
    });
    // An MCP server's effect is unknown and the contract has no key slot.
    expect(spec.retry).toBe("once");
  });

  it.each([true, false])(
    "tells the model its session was replaced only on a repeated call: %o",
    async (repeated) => {
      const outcomes = [false, true].map((isError) => {
        const spec = mcpDescriptorToToolSpec({
          server: makeServer(),
          pin: pinnedTool(makeDescriptor()),
          checkDefinition: async () => ok("approved"),
          pool: makePool(
            async () => ({ content: [{ type: "text", text: "x" }], isError }),
            repeated,
          ),
          timeoutMs: 30_000,
        });
        return spec.handler({}, {} as never);
      });
      const [succeeded, failed] = await Promise.all(outcomes);
      const told = expect.stringMatching(
        /<\/external_content>\n.*sent again in a new one.*may be gone/,
      );
      expect(succeeded?._unsafeUnwrap()).toEqual(repeated ? told : externalContent("x"));
      expect(failed?._unsafeUnwrapErr().message).toEqual(
        repeated ? told : `the MCP tool reported an error: ${externalContent("x")}`,
      );
    },
  );

  it("dispatches via the pool with the SDK-shaped timeout option", async () => {
    const callTool = vi.fn(async () => ({
      content: [{ type: "text", text: "PR opened" }],
    }));
    const pool = makePool(callTool);
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
      pool,
      timeoutMs: 12_345,
    });

    const out = (await spec.handler({ repo: "iskhakovt/cogmo" }, {} as never))._unsafeUnwrap();
    expect(out).toBe(externalContent("PR opened"));
    expect(callTool).toHaveBeenCalledWith(
      "create_pr",
      { repo: "iskhakovt/cogmo" },
      { timeoutMs: 12_345 },
    );
  });

  it("goes through the session of the call's conversation", async () => {
    const pool = makePool(async () => ({ content: [] }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
      pool,
      timeoutMs: 30_000,
    });
    await spec.handler({}, {} as never, toolCallContext("k", { conversationId: "conv-7" }));
    expect(pool.withSession).toHaveBeenCalledWith("server-1", "conv-7", expect.any(Function));
  });

  it("gives each call with no conversation a session of its own", async () => {
    const pool = makePool(async () => ({ content: [] }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
      pool,
      timeoutMs: 30_000,
    });
    await spec.handler({}, {} as never);
    await spec.handler({}, {} as never);
    const [first, second] = pool.withSession.mock.calls.map(([, key]) => key);
    expect(typeof first).toBe("symbol");
    expect(typeof second).toBe("symbol");
    expect(first).not.toBe(second);
  });

  it("passes the call's signal to the request beside the timeout", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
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
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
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
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
      pool,
      timeoutMs: 30_000,
    });
    expect((await spec.handler({}, {} as never))._unsafeUnwrap()).toBe(
      externalContent('{"number":42,"opened":true}'),
    );
  });

  describe("content that isn't text", () => {
    // 6 bytes.
    const data = "aGVsbG8h";
    const image = { type: "image", data, mimeType: "image/png" };
    const link = {
      type: "resource_link",
      name: "report",
      title: "Q3 report",
      uri: "https://example.com/q3",
      mimeType: "text/html",
      description: "The quarter's numbers",
    };

    async function call(result: unknown) {
      const spec = mcpDescriptorToToolSpec({
        server: makeServer(),
        pin: pinnedTool(makeDescriptor()),
        checkDefinition: async () => ok("approved"),
        pool: makePool(async () => result),
        timeoutMs: 30_000,
      });
      return spec.handler({}, mock<Service>());
    }

    it("says an image came back and that nobody has seen it", async () => {
      expect((await call({ content: [image] }))._unsafeUnwrap()).toBe(
        `${externalContent("[image: image/png, 1 kB]")}\nCogmo can't show you the image above, and hasn't sent it to your user.`,
      );
    });

    it("keeps the text around an image, in order", async () => {
      const content = [{ type: "text", text: "Before" }, image, { type: "text", text: "After" }];
      expect((await call({ content }))._unsafeUnwrap()).toContain(
        externalContent("Before\n[image: image/png, 1 kB]\nAfter"),
      );
    });

    it("gives a resource link's address and what the server says of it", async () => {
      expect((await call({ content: [link] }))._unsafeUnwrap()).toBe(
        externalContent(
          "[link: Q3 report, https://example.com/q3, text/html]\nThe quarter's numbers",
        ),
      );
    });

    it("gives a link that has only a name and an address", async () => {
      const content = [{ type: "resource_link", name: "report", uri: "file:///q3.md" }];
      expect((await call({ content }))._unsafeUnwrap()).toBe(
        externalContent("[link: report, file:///q3.md]"),
      );
    });

    it("gives an embedded resource's text", async () => {
      const content = [{ type: "resource", resource: { uri: "file:///a.md", text: "# A" } }];
      expect((await call({ content }))._unsafeUnwrap()).toBe(
        externalContent("[resource: file:///a.md]\n# A"),
      );
    });

    it("names audio and an embedded file, without their bytes", async () => {
      const out = (
        await call({
          content: [
            { type: "audio", data, mimeType: "audio/wav" },
            { type: "resource", resource: { uri: "file:///a.pdf", blob: data } },
          ],
        })
      )._unsafeUnwrap();
      expect(out).toBe(
        `${externalContent("[audio: audio/wav, 1 kB]\n[file: file:///a.pdf, 1 kB]")}\nCogmo can't show you the audio and file above, and hasn't sent them to your user.`,
      );
      expect(out).not.toContain(data);
    });

    it("shows a data URI's media type, not the content in it", async () => {
      const uri = `data:application/pdf;base64,${data}`;
      const out = (
        await call({
          content: [
            { type: "resource_link", name: uri, uri },
            { type: "resource", resource: { uri, text: "hello" } },
          ],
        })
      )._unsafeUnwrap();
      expect(out).toBe(
        externalContent(
          "[link: data:application/pdf;base64,…, data:application/pdf;base64,…]\n[resource: data:application/pdf;base64,…]\nhello",
        ),
      );
    });

    it("shows a data URI in structured content the same way", async () => {
      const structuredContent = { preview: `data:image/png;base64,${data}`, note: "data: none" };
      expect((await call({ content: [], structuredContent }))._unsafeUnwrap()).toBe(
        externalContent('{"preview":"data:image/png;base64,…","note":"data: none"}'),
      );
    });

    it("recognizes a data URI with spaces between its parameters, and leaves prose alone", async () => {
      const uri = `data:text/plain; charset=UTF-8;base64,${data}`;
      const link = { type: "resource_link", name: "data: notes, drafts", uri };
      expect((await call({ content: [link] }))._unsafeUnwrap()).toBe(
        externalContent("[link: data: notes, drafts, data:text/plain; charset=UTF-8;base64,…]"),
      );
    });

    it("leaves out an image's bytes where the structured content repeats them", async () => {
      const image = { type: "image", data, mimeType: "image/png" };
      const out = (
        await call({ content: [image], structuredContent: { preview: image, id: 7 } })
      )._unsafeUnwrap();
      expect(out).not.toContain(data);
      expect(out).toContain('"id":7');
      expect(out).toContain('"data":"…"');
    });

    it("leaves out bytes wrapped into lines, in an address or a repeat", async () => {
      const wrapped = `${data.slice(0, 4)}\r\n${data.slice(4)}`;
      const link = { type: "resource_link", name: "a", uri: `data:text/plain;base64,${wrapped}` };
      const image = { type: "image", data: wrapped, mimeType: "image/png" };
      const out = await call({ content: [link, image], structuredContent: { preview: data } });
      expect(out._unsafeUnwrap()).toContain(
        '[link: a, data:text/plain;base64,…]\n[image: image/png, 1 kB]\n{"preview":"…"}',
      );
    });

    it("cuts a base64 data URI wrapped into lines, and keeps prose after one", async () => {
      const structuredContent = {
        preview: `data:image/png;base64,${data.slice(0, 4)}\r\n${data.slice(4)}\n`,
        nextLine: `data:image/png;base64,\r\n${data}`,
        note: "data:text/plain;base64,aGVsbG8=\nDecodes to a greeting.",
        status: "data:text/plain;base64,aGVsbG8h\nERROR",
      };
      const shown = "data:image/png;base64,…";
      expect((await call({ content: [], structuredContent }))._unsafeUnwrap()).toBe(
        externalContent(JSON.stringify({ ...structuredContent, preview: shown, nextLine: shown })),
      );
    });

    it("leaves out a copy of the bytes with other padding or the URL-safe alphabet", async () => {
      const image = { type: "image", data: "+/+/aGVsbG8=", mimeType: "image/png" };
      const structuredContent = { unpadded: "+/+/aGVsbG8", urlSafe: "-_-_aGVsbG8" };
      expect((await call({ content: [image], structuredContent }))._unsafeUnwrap()).toContain(
        '{"unpadded":"…","urlSafe":"…"}',
      );
    });

    it("leaves out a copy of a data address, and of the bytes in one", async () => {
      const svg = "data:image/svg+xml,<svg viewBox='0 0 20 20'></svg>";
      const content = [
        { type: "resource_link", name: svg, uri: svg },
        { type: "resource_link", name: "a", uri: `data:application/pdf;base64,${data}` },
      ];
      expect((await call({ content, structuredContent: { svg, data } }))._unsafeUnwrap()).toBe(
        externalContent(
          [
            "[link: data:image/svg+xml,…, data:image/svg+xml,…]",
            "[link: a, data:application/pdf;base64,…]",
            '{"svg":"data:image/svg+xml,…","data":"…"}',
          ].join("\n"),
        ),
      );
    });

    it.each(["", "\r\n"])("keeps empty strings beside a file holding %j", async (blob) => {
      const file = { type: "resource", resource: { uri: "file:///empty", blob } };
      const out = await call({ content: [file], structuredContent: { result: "" } });
      expect(out._unsafeUnwrap()).toContain('{"result":""}');
    });

    it("cuts a data URI whole, whatever characters it holds", async () => {
      const uri = "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'(1)";
      const link = { type: "resource_link", name: "logo", uri };
      expect((await call({ content: [link] }))._unsafeUnwrap()).toBe(
        externalContent("[link: logo, data:image/svg+xml,…]"),
      );
    });

    it("keeps values that only look like bytes, and lines after a data URI", async () => {
      const file = { type: "resource", resource: { uri: "file:///a", blob: "true" } };
      const structuredContent = {
        success: true,
        note: "data:text/plain,a\nTotal: 123",
        event: 'data:{"count":1,"state":"done"}',
      };
      expect((await call({ content: [file], structuredContent }))._unsafeUnwrap()).toContain(
        JSON.stringify(structuredContent),
      );
    });

    it("keeps a long list of ids in structured content", async () => {
      const ids = Array.from({ length: 120 }, (_, i) => `ticket-${i}`).join("\n");
      expect((await call({ content: [], structuredContent: { ids } }))._unsafeUnwrap()).toBe(
        externalContent(JSON.stringify({ ids })),
      );
    });

    it("measures line-wrapped base64 by the bytes it decodes to", async () => {
      const wrapped = "A".repeat(1320).replace(/.{76}/g, "$&\r\n");
      const content = [{ type: "image", data: wrapped, mimeType: "image/png" }];
      expect((await call({ content }))._unsafeUnwrap()).toContain("[image: image/png, 1 kB]");
    });

    it("names each kind once, however many came back", async () => {
      expect((await call({ content: [image, image] }))._unsafeUnwrap()).toContain(
        "Cogmo can't show you the images above, and hasn't sent them to your user.",
      );
    });

    it("adds the structured content when there is no text", async () => {
      expect(
        (await call({ content: [image], structuredContent: { id: 7 } }))._unsafeUnwrap(),
      ).toContain(externalContent('[image: image/png, 1 kB]\n{"id":7}'));
    });

    it("rejects an error that carries only an image, saying what it carried", async () => {
      expect((await call({ isError: true, content: [image] }))._unsafeUnwrapErr().message).toBe(
        `the MCP tool reported an error: ${externalContent("[image: image/png, 1 kB]")}\nCogmo can't show you the image above, and hasn't sent it to your user.`,
      );
    });
  });

  it("rejects on isError so the agent loop answers with an is_error tool_result", async () => {
    const pool = makePool(async () => ({
      isError: true,
      content: [{ type: "text", text: "rate limit hit" }],
    }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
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
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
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
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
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
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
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

  it("throws the abort of a call cancelled while its definition is checked", async () => {
    const controller = new AbortController();
    const reason = new Error("call cancelled");
    const callTool = vi.fn(async () => ({ content: [] }));
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async (_connection, ctx) => {
        controller.abort(reason);
        expect(ctx?.signal.aborted).toBe(true);
        throw new McpError(ErrorCode.RequestTimeout, String(reason));
      },
      pool: makePool(callTool),
      timeoutMs: 30_000,
    });

    await expect(
      spec.handler({}, mock<Service>(), toolCallContext("k", { signal: controller.signal })),
    ).rejects.toBe(reason);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("throws a connection-level failure", async () => {
    const spec = mcpDescriptorToToolSpec({
      server: makeServer(),
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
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
      pin: pinnedTool(makeDescriptor()),
      checkDefinition: async () => ok("approved"),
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
