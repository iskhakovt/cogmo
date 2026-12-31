import { getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { err } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { expectDefined } from "../../test/assertions.js";
import { captureLogLines } from "../../test/log-lines.js";
import { SdkMcpConnection } from "./client.js";

/**
 * `SdkMcpConnection` is mostly an SDK passthrough — real-server behaviour is
 * covered by `mcp.integration.test.ts`. The unit tests here pin the wiring
 * we own: notification-handler dispatch and idempotent close-listener
 * notification through the `transport.onclose` path.
 */

const SERVER_ID = "server-1";

interface FakeTransport extends Transport {
  triggerClose(): void;
  triggerError(err: Error): void;
}

function fakeTransport(): FakeTransport {
  const t: Partial<FakeTransport> = {
    start: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {
      t.onclose?.();
    }),
  };
  t.triggerClose = () => t.onclose?.();
  t.triggerError = (err: Error) => t.onerror?.(err);
  return t as FakeTransport;
}

interface FakeClientHandle extends Pick<Client, "connect" | "close"> {
  /** Fire the registered tools/list_changed handler from the test. */
  fireToolsChanged(): void;
}

function fakeClient(): FakeClientHandle {
  let toolsChangedHandler: (() => void | Promise<void>) | null = null;
  return {
    connect: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    setNotificationHandler: vi.fn((_schema: unknown, handler: () => void | Promise<void>) => {
      toolsChangedHandler = handler;
    }),
    fireToolsChanged: () => {
      if (toolsChangedHandler) toolsChangedHandler();
    },
  } as unknown as FakeClientHandle;
}

/** A connection to an in-process server that answers `tools/list` with `page(cursor)`. */
async function listingConnection(
  page: (cursor: string | undefined) => { names: string[]; nextCursor?: string },
): Promise<SdkMcpConnection> {
  const server = new Server({ name: "paged", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
    const { names, nextCursor } = page(params?.cursor);
    return {
      tools: names.map((name) => ({ name, inputSchema: { type: "object" as const } })),
      ...(nextCursor !== undefined && { nextCursor }),
    };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const conn = new SdkMcpConnection(
    new Client({ name: "cogmo", version: "1.0.0" }),
    clientSide,
    SERVER_ID,
  );
  await conn.connect();
  return conn;
}

describe("SdkMcpConnection", () => {
  it("notifies onToolsChanged subscribers when the SDK emits tools/list_changed", async () => {
    const client = fakeClient();
    const transport = fakeTransport();
    const conn = new SdkMcpConnection(client as unknown as Client, transport, SERVER_ID);
    await conn.connect();

    const cb = vi.fn();
    conn.onToolsChanged(cb);
    client.fireToolsChanged();
    expect(cb).toHaveBeenCalledTimes(1);

    // Multiple subscribers each fire on the same event.
    const cb2 = vi.fn();
    conn.onToolsChanged(cb2);
    client.fireToolsChanged();
    expect(cb).toHaveBeenCalledTimes(2);
    expect(cb2).toHaveBeenCalledTimes(1);
  });

  it("unsubscribe stops further notifications", async () => {
    const client = fakeClient();
    const transport = fakeTransport();
    const conn = new SdkMcpConnection(client as unknown as Client, transport, SERVER_ID);
    await conn.connect();

    const cb = vi.fn();
    const off = conn.onToolsChanged(cb);
    off();
    client.fireToolsChanged();
    expect(cb).not.toHaveBeenCalled();
  });

  it("fires onClose listeners exactly once when the transport closes remotely", async () => {
    const client = fakeClient();
    const transport = fakeTransport();
    const conn = new SdkMcpConnection(client as unknown as Client, transport, SERVER_ID);
    await conn.connect();

    const cb = vi.fn();
    conn.onClose(cb);
    transport.triggerClose();
    transport.triggerClose(); // idempotent — must not double-fire
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("close() routes through transport.onclose so listeners are notified", async () => {
    const client = fakeClient();
    const transport = fakeTransport();
    const conn = new SdkMcpConnection(client as unknown as Client, transport, SERVER_ID);
    await conn.connect();

    const cb = vi.fn();
    conn.onClose(cb);
    await conn.close();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("invokes onClose immediately if subscribed after the connection is already closed", async () => {
    const client = fakeClient();
    const transport = fakeTransport();
    const conn = new SdkMcpConnection(client as unknown as Client, transport, SERVER_ID);
    await conn.connect();
    transport.triggerClose();

    const cb = vi.fn();
    conn.onClose(cb);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("logs the cause when the transport reports an error", async () => {
    // The SDK's stdio transport reacts to a read-buffer overflow by handing
    // the reason to `onerror` and then closing; streamable-HTTP does the same
    // for a response whose media type is neither `application/json` nor
    // `text/event-stream`. `onclose` carries no reason, so an unwired
    // `onerror` leaves the operator with a disconnect and no cause.
    const lines = captureLogLines("warn");
    const transport = fakeTransport();
    const conn = new SdkMcpConnection(fakeClient() as unknown as Client, transport, SERVER_ID);
    await conn.connect();

    transport.triggerError(new SyntaxError("Unexpected token in PLANTED-TEXT"));

    expect(lines()).toEqual([
      expect.objectContaining({
        msg: "MCP transport error",
        err: { name: "SyntaxError", frames: expect.any(Array) },
        serverId: SERVER_ID,
      }),
    ]);
    expect(JSON.stringify(lines())).not.toContain("PLANTED-TEXT");
  });

  it("logs a line of the server's stderr with the server's id", async () => {
    const lines = captureLogLines("warn");
    const stderr = new PassThrough();
    const transport = Object.assign(fakeTransport(), { stderr });
    const conn = new SdkMcpConnection(fakeClient() as unknown as Client, transport, SERVER_ID);
    await conn.connect();

    stderr.write("Traceback\n");

    await vi.waitFor(() =>
      expect(lines()).toEqual([
        expect.objectContaining({ mcpStderr: "Traceback", serverId: SERVER_ID }),
      ]),
    );
  });

  it("registers onerror before connect so the SDK chains rather than replaces it", async () => {
    // `Protocol.connect` captures the transport's existing handlers and calls
    // them ahead of its own. Registering after connect would overwrite the
    // SDK's error routing; registering before is what keeps both live.
    const client = fakeClient();
    const transport = fakeTransport();
    let onErrorAtConnect: unknown;
    vi.mocked(client.connect).mockImplementation(async () => {
      onErrorAtConnect = transport.onerror;
    });

    const conn = new SdkMcpConnection(client as unknown as Client, transport, SERVER_ID);
    await conn.connect();

    expect(onErrorAtConnect).toBeTypeOf("function");
  });

  it("shares one teardown between close calls, each resolving once it is done", async () => {
    const client = fakeClient();
    const transport = fakeTransport();
    const teardown = Promise.withResolvers<void>();
    vi.mocked(client.close).mockImplementation(async () => {
      await teardown.promise;
      await transport.close();
    });
    const conn = new SdkMcpConnection(client as unknown as Client, transport, SERVER_ID);
    await conn.connect();

    let settled = 0;
    const first = conn.close().then(() => settled++);
    const second = conn.close().then(() => settled++);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(0);

    teardown.resolve();
    await Promise.all([first, second]);
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("hands callTool's timeout and a signal of the request's own to the SDK", async () => {
    const client = fakeClient();
    const callTool = vi.fn(async () => ({ content: [] }));
    const sdk = Object.assign(client, { callTool });
    const conn = new SdkMcpConnection(sdk as unknown as Client, fakeTransport(), SERVER_ID);
    await conn.connect();
    const signal = new AbortController().signal;

    await conn.callTool("x", { a: 1 }, { timeoutMs: 1000, signal });

    expect(callTool).toHaveBeenCalledWith({ name: "x", arguments: { a: 1 } }, undefined, {
      timeout: 1000,
      signal: expect.any(AbortSignal),
    });
  });

  it("leaves the caller's signal as it found it once a request settles", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = new Server({ name: "probe", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      if (request.params.name === "fails") throw new McpError(ErrorCode.InternalError, "boom");
      return { content: [] };
    });
    await server.connect(serverSide);
    const sent = vi.spyOn(clientSide, "send");
    const conn = new SdkMcpConnection(
      new Client({ name: "cogmo", version: "1" }),
      clientSide,
      SERVER_ID,
    );
    await conn.connect();
    const caller = new AbortController();

    await conn.callTool("ok", {}, { timeoutMs: 1000, signal: caller.signal });
    await expect(
      conn.callTool("fails", {}, { timeoutMs: 1000, signal: caller.signal }),
    ).rejects.toThrow(/boom/);

    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    caller.abort(new Error("call cancelled"));
    const methods = sent.mock.calls.map(([message]) =>
      "method" in message ? message.method : null,
    );
    expect(methods).not.toContain("notifications/cancelled");
    await conn.close();
  });

  it("cancels the request in flight when the caller's signal aborts", async () => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = new Server({ name: "probe", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(CallToolRequestSchema, () => new Promise(() => {}));
    await server.connect(serverSide);
    const sent = vi.spyOn(clientSide, "send");
    const conn = new SdkMcpConnection(
      new Client({ name: "cogmo", version: "1" }),
      clientSide,
      SERVER_ID,
    );
    await conn.connect();
    const caller = new AbortController();

    const call = conn.callTool("hangs", {}, { timeoutMs: 10_000, signal: caller.signal });
    await vi.waitFor(() =>
      expect(sent.mock.calls.some(([m]) => "method" in m && m.method === "tools/call")).toBe(true),
    );
    caller.abort(new Error("call cancelled"));

    await expect(call).rejects.toThrow(/call cancelled/);
    expect(
      sent.mock.calls.some(([m]) => "method" in m && m.method === "notifications/cancelled"),
    ).toBe(true);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    await conn.close();
  });

  /** A connection whose requests fail with `error`, in a session or in none. */
  async function failing(error: Error, sessionId: string | undefined) {
    const request = vi.fn().mockRejectedValue(error);
    const client = Object.assign(fakeClient(), {
      callTool: request,
      listTools: request,
    }) as unknown as Client;
    const transport = Object.assign(fakeTransport(), sessionId !== undefined && { sessionId });
    const conn = new SdkMcpConnection(client, transport, SERVER_ID);
    await conn.connect();
    return conn;
  }

  /** What a call resolves to on such a connection. */
  async function failingCall(error: Error, sessionId: string | undefined) {
    return (await failing(error, sessionId)).callTool("x", {}, { timeoutMs: 1000 });
  }

  it("reads a 404 to a session's request as the session ended", async () => {
    const error = new StreamableHTTPError(404, "gone");
    expect(await failingCall(error, "s-1")).toEqual(err({ code: "session_ended", error }));
    const conn = await failing(error, "s-1");
    expect(await conn.listTools({ timeoutMs: 1000 })).toEqual(
      err({ code: "session_ended", error }),
    );
  });

  it.each([
    ["a 404 without a session", new StreamableHTTPError(404, "no such page"), undefined],
    ["a 400", new StreamableHTTPError(400, "Session not found"), "s-1"],
    ["a 500", new StreamableHTTPError(500, "oops"), "s-1"],
    ["a refused connection", new TypeError("fetch failed"), "s-1"],
    ["a timeout", new McpError(ErrorCode.RequestTimeout, "timed out"), "s-1"],
  ])("throws %s", async (_name, error, sessionId) => {
    await expect(failingCall(error, sessionId)).rejects.toBe(error);
  });

  it("lists the tools of every page the server answers with", async () => {
    const pages = new Map<string | undefined, { names: string[]; nextCursor?: string }>([
      [undefined, { names: ["a", "b"], nextCursor: "p2" }],
      ["p2", { names: ["c"], nextCursor: "p3" }],
      ["p3", { names: ["d"] }],
    ]);
    const conn = await listingConnection((cursor) => expectDefined(pages.get(cursor), "page"));

    const tools = (await conn.listTools({ timeoutMs: 1000 }))._unsafeUnwrap();
    expect(tools.map((t) => t.name)).toEqual(["a", "b", "c", "d"]);
  });

  it("fails the listing of a server whose pages never end", async () => {
    const page = vi.fn(() => ({ names: ["a"], nextCursor: "again" }));
    const conn = await listingConnection(page);

    await expect(conn.listTools({ timeoutMs: 1000 })).rejects.toThrow(/100 pages/);
    expect(page).toHaveBeenCalledTimes(100);
  });

  it("asks for no further page once the caller aborts", async () => {
    const caller = new AbortController();
    const page = vi.fn(() => {
      caller.abort(new Error("cancelled"));
      return { names: ["a"], nextCursor: "again" };
    });
    const conn = await listingConnection(page);

    await expect(conn.listTools({ timeoutMs: 1000, signal: caller.signal })).rejects.toThrow(
      /cancelled/,
    );
    expect(page).toHaveBeenCalledOnce();
  });

  it("rejects callTool / listTools after close", async () => {
    const client = fakeClient();
    const transport = fakeTransport();
    const conn = new SdkMcpConnection(client as unknown as Client, transport, SERVER_ID);
    await conn.connect();
    await conn.close();
    await expect(conn.callTool("x", {}, { timeoutMs: 1000 })).rejects.toThrow(/closed/);
    await expect(conn.listTools({ timeoutMs: 1000 })).rejects.toThrow(/closed/);
  });

  it("calls terminateSession() before close for streamable-http transports", async () => {
    const { client, httpTransport } = setupHttpConn();
    const order: string[] = [];
    const terminateSession = vi
      .spyOn(httpTransport, "terminateSession")
      .mockImplementation(async () => {
        order.push("terminate");
      });
    const transportClose = vi.spyOn(httpTransport, "close").mockImplementation(async () => {
      order.push("close");
      httpTransport.onclose?.();
    });

    const conn = new SdkMcpConnection(client, httpTransport as unknown as Transport, SERVER_ID);
    await conn.connect();
    await conn.close();

    expect(terminateSession).toHaveBeenCalledOnce();
    expect(transportClose).toHaveBeenCalledOnce();
    expect(order).toEqual(["terminate", "close"]);
  });

  it("sends no DELETE for a session the server has ended", async () => {
    const { client, httpTransport } = setupHttpConn();
    vi.spyOn(httpTransport, "sessionId", "get").mockReturnValue("s-1");
    const terminateSession = vi.spyOn(httpTransport, "terminateSession").mockResolvedValue();
    client.callTool.mockRejectedValue(new StreamableHTTPError(404, "gone"));

    const conn = new SdkMcpConnection(client, httpTransport as unknown as Transport, SERVER_ID);
    await conn.connect();
    expect((await conn.callTool("x", {}, { timeoutMs: 1000 })).isErr()).toBe(true);
    await conn.close();
    expect(terminateSession).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("swallows terminateSession errors so close still completes", async () => {
    const { client, httpTransport } = setupHttpConn();
    vi.spyOn(httpTransport, "terminateSession").mockRejectedValue(
      new Error("server said PLANTED-TEXT"),
    );
    const lines = captureLogLines("debug");
    vi.spyOn(httpTransport, "close").mockImplementation(async () => {
      httpTransport.onclose?.();
    });

    const conn = new SdkMcpConnection(client, httpTransport as unknown as Transport, SERVER_ID);
    await conn.connect();

    const cb = vi.fn();
    conn.onClose(cb);
    await expect(conn.close()).resolves.toBeUndefined();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([
      expect.objectContaining({
        err: { name: "Error", frames: expect.any(Array) },
        serverId: SERVER_ID,
      }),
    ]);
    expect(JSON.stringify(lines())).not.toContain("PLANTED-TEXT");
  });
});

/**
 * The HTTP tests need a real {@link StreamableHTTPClientTransport} so the
 * `instanceof` guard in `SdkMcpConnection.close()` fires; the SDK Client
 * is fully mocked via `mock<T>()` (per `testing.md`'s mocking guidance), with
 * `client.close()` wired to propagate into the transport so the existing
 * `onclose` plumbing still fires.
 */
function setupHttpConn(): {
  client: ReturnType<typeof mock<Client>>;
  httpTransport: StreamableHTTPClientTransport;
} {
  const client = mock<Client>();
  const httpTransport = new StreamableHTTPClientTransport(new URL("https://example.test/mcp"));
  client.close.mockImplementation(async () => {
    await httpTransport.close();
  });
  return { client, httpTransport };
}
