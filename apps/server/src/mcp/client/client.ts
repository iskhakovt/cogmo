import { createInterface } from "node:readline";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { err, ok, type Result } from "neverthrow";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import type { McpToolDescriptor } from "../config.js";
import type { McpSessionEnded } from "../errors.js";

/** The most pages one listing reads: a cursor that repeats would never end it. */
const MAX_TOOL_PAGES = 100;

/**
 * The connection-shape the rest of the MCP module depends on. Decoupled
 * from the SDK so the pool / adapter / registry can be unit-tested with a
 * fake `McpConnection` (no subprocess required).
 */
export interface McpConnection {
  /**
   * `signal` cancels the request, as `timeoutMs` does. `session_ended` says the
   * tool did not run; it may have on any failure this throws.
   */
  callTool(
    name: string,
    input: unknown,
    opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<Result<unknown, McpSessionEnded>>;
  /**
   * Every tool the server offers, across the pages of `tools/list`. Each page
   * has `timeoutMs`; `signal` cancels the page in flight and those after it.
   */
  listTools(opts: {
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<Result<readonly McpToolDescriptor[], McpSessionEnded>>;
  /** Subscribe to `tools/list_changed` notifications. Returns an unsubscribe fn. */
  onToolsChanged(cb: () => void): () => void;
  /** Subscribe to transport close. Returns an unsubscribe fn. */
  onClose(cb: () => void): () => void;
  close(): Promise<void>;
}

/**
 * SDK-backed implementation. Wraps an SDK `Client` + `Transport`, forwards
 * server stderr to the structured log, surfaces transport-close as a
 * subscribable event, and lets callers pass a per-call timeout straight
 * through to the SDK (which honours it natively via `RequestOptions.timeout`).
 */
export class SdkMcpConnection implements McpConnection {
  #client: Client;
  #transport: Transport;
  #serverId: string;
  #closed = false;
  #sessionEnded = false;
  #closing: Promise<void> | undefined;
  #closeListeners = new Set<() => void>();
  #toolsChangedListeners = new Set<() => void>();

  constructor(client: Client, transport: Transport, serverId: string) {
    this.#client = client;
    this.#transport = transport;
    this.#serverId = serverId;
  }

  /**
   * Run the `initialize` handshake. It takes no signal: the MCP spec forbids
   * cancelling `initialize`, so a caller abandons it by calling `close()`.
   */
  async connect(): Promise<void> {
    // Wire transport-close before connect — connect() can fail and close in
    // the same tick; we want the callback registered first. The handler is
    // the SINGLE place that flips `#closed` and notifies listeners — both
    // remote-initiated drops and our own `close()` flow through this path,
    // so subscribers get notified exactly once regardless of who closed.
    this.#transport.onclose = () => {
      if (this.#closed) return; // idempotency only — already fired
      this.#closed = true;
      for (const cb of this.#closeListeners) cb();
      this.#closeListeners.clear();
    };
    // Transport-level errors are the only place several fatal conditions
    // announce themselves: a stdio frame overrunning the read buffer, or a
    // streamable-HTTP peer answering with a media type that is neither
    // `application/json` nor `text/event-stream`. Both surface here and then
    // close the connection, so without this handler the operator sees a bare
    // disconnect with no cause. `Protocol.connect` chains onto whatever
    // handler it finds rather than replacing it, so registering before
    // `connect()` keeps the SDK's own error routing intact.
    this.#transport.onerror = (err) => {
      logger.warn({ err: loggableError(err), serverId: this.#serverId }, "MCP transport error");
    };
    await this.#client.connect(this.#transport);

    this.#client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      for (const cb of this.#toolsChangedListeners) cb();
    });

    // Stdio transports expose `stderr` only when constructed with stderr: "pipe"
    // (which createTransport does). Forward whatever the server writes —
    // line-buffered via readline so multi-line tracebacks (common from Python
    // MCP servers) aren't fragmented across log entries by chunk boundaries.
    const stderr = (this.#transport as { stderr?: NodeJS.ReadableStream }).stderr;
    if (stderr) {
      const rl = createInterface({ input: stderr, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (line.length > 0)
          logger.warn({ mcpStderr: line, serverId: this.#serverId }, "MCP server stderr");
      });
    }
  }

  async callTool(
    name: string,
    input: unknown,
    opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<Result<unknown, McpSessionEnded>> {
    return this.#inSession(() => this.#callTool(name, input, opts));
  }

  async #inSession<T>(request: () => Promise<T>): Promise<Result<T, McpSessionEnded>> {
    if (this.#closed) throw new Error("MCP connection is closed");
    // The spec has a server answer an ended session's id with 404. Without an
    // id, a 404 is about the address.
    const inSession = this.#transport.sessionId !== undefined;
    try {
      return ok(await request());
    } catch (e) {
      if (inSession && e instanceof StreamableHTTPError && e.code === 404) {
        this.#sessionEnded = true;
        return err({ code: "session_ended", error: e });
      }
      throw e;
    }
  }

  async #callTool(
    name: string,
    input: unknown,
    opts: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<unknown> {
    const params = { name, arguments: (input ?? {}) as Record<string, unknown> };
    return this.#request(opts, (options) => this.#client.callTool(params, undefined, options));
  }

  /** `send` under the caller's timeout and signal. */
  async #request<T>(
    opts: { timeoutMs: number; signal?: AbortSignal },
    send: (options: RequestOptions) => Promise<T>,
  ): Promise<T> {
    const caller = opts.signal;
    if (caller === undefined) return send({ timeout: opts.timeoutMs });
    // The SDK never removes the abort listener it adds, and on an abort after
    // the request settled it cancels the settled request; it gets a signal of
    // its own, which the caller's abort reaches only while the request runs.
    const request = new AbortController();
    const relay = () => request.abort(caller.reason);
    caller.addEventListener("abort", relay, { once: true });
    if (caller.aborted) relay();
    try {
      return await send({ timeout: opts.timeoutMs, signal: request.signal });
    } finally {
      caller.removeEventListener("abort", relay);
    }
  }

  async listTools(opts: {
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<Result<readonly McpToolDescriptor[], McpSessionEnded>> {
    return this.#inSession(() => this.#listTools(opts));
  }

  async #listTools(opts: {
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<readonly McpToolDescriptor[]> {
    const pages: McpToolDescriptor[][] = [];
    let cursor: string | undefined;
    while (pages.length < MAX_TOOL_PAGES) {
      opts.signal?.throwIfAborted();
      const params = cursor === undefined ? {} : { cursor };
      const result = await this.#request(opts, (options) =>
        this.#client.listTools(params, options),
      );
      pages.push(
        result.tools.map((t) => ({
          name: t.name,
          description: t.description ?? "",
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object" },
        })),
      );
      cursor = result.nextCursor;
      if (cursor === undefined) return pages.flat();
    }
    throw new Error(`tools/list did not end after ${MAX_TOOL_PAGES} pages`);
  }

  onToolsChanged(cb: () => void): () => void {
    this.#toolsChangedListeners.add(cb);
    return () => {
      this.#toolsChangedListeners.delete(cb);
    };
  }

  onClose(cb: () => void): () => void {
    if (this.#closed) {
      cb();
      return () => {};
    }
    this.#closeListeners.add(cb);
    return () => {
      this.#closeListeners.delete(cb);
    };
  }

  /** Every call shares one teardown, and resolves once it is done. */
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    if (this.#closed) return;
    // Streamable-HTTP servers (Linear, Notion, Atlassian) keep per-session
    // state keyed by `Mcp-Session-Id`; the DELETE tells the server to release
    // it rather than hold it until server-side expiry. Best-effort: the server
    // may answer 405 (per spec), be gone, or miss the deadline `createTransport`
    // puts on the request. Other transports have no session to end. One the
    // server has ended gets none: a server that reuses ids would end whichever
    // session has the id by now.
    if (!this.#sessionEnded && this.#transport instanceof StreamableHTTPClientTransport) {
      try {
        await this.#transport.terminateSession();
      } catch (err) {
        logger.debug(
          { err: loggableError(err), serverId: this.#serverId },
          "MCP streamable-http terminateSession failed; continuing close",
        );
      }
    }
    // Don't pre-set #closed — let `client.close()` propagate to the
    // transport, whose `onclose` handler flips state and notifies listeners.
    // This keeps remote-initiated and explicit close paths symmetric.
    await this.#client.close();
    // Safety net: if the SDK transport didn't fire `onclose` for some reason
    // (different transport impl, edge condition), notify here. Idempotency
    // is guaranteed by the `if (this.#closed) return` guard inside the
    // handler — if the transport already fired, this is a no-op.
    if (!this.#closed) {
      this.#closed = true;
      for (const cb of this.#closeListeners) cb();
      this.#closeListeners.clear();
    }
  }
}
