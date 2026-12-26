import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ok } from "neverthrow";
import { match, P } from "ts-pattern";
import { z } from "zod";
import { externalContent } from "../agent/envelope.js";
import { reject, type ToolOutcome, type ToolSpec } from "../agent/tools.js";
import type { JsonSchema } from "../llm/types.js";
import { logger } from "../logger.js";
import { describeError } from "../util/describe-error.js";
import { loggableError } from "../util/loggable-error.js";
import type { McpConnectionPool } from "./client/pool.js";
import { composeMcpToolName, type McpServer, type McpToolDescriptor } from "./config.js";
import { describeMcpPoolError, type McpPoolError } from "./errors.js";

export interface McpToolAdapterOptions {
  server: McpServer;
  descriptor: McpToolDescriptor;
  pool: McpConnectionPool;
  /** Per-call timeout in ms, passed straight through to the SDK. */
  timeoutMs: number;
}

/**
 * Wrap an MCP tool descriptor as a `ToolSpec` the agent loop dispatches
 * through. The call reaches an external system whose effect is unknown, so it
 * is retried by no attempt (`retry: "once"`). All the server wrote, errors
 * included, reaches the model as external content (design/agents.md → Content
 * from Outside).
 */
export function mcpDescriptorToToolSpec(opts: McpToolAdapterOptions): ToolSpec {
  return {
    name: composeMcpToolName(opts.server.name, opts.descriptor.name),
    description: opts.descriptor.description,
    inputSchema: descriptorToJsonSchema(opts.descriptor),
    // Retry once: the server's effect is unknown and the contract has no key slot.
    retry: "once",
    requires: "any_turn",
    handler: async (input, _service, ctx) => {
      const conn = await opts.pool.getConnection(opts.server.id);
      if (conn.isErr()) return reject(poolFailure(conn.error));
      let result: unknown;
      try {
        result = await conn.value.callTool(opts.descriptor.name, input, {
          timeoutMs: opts.timeoutMs,
          ...(ctx !== undefined && { signal: ctx.signal }),
        });
      } catch (e) {
        // The SDK rejects an aborted call with the timeout's code, so a
        // cancelled call is told apart by its signal and throws its abort.
        ctx?.signal.throwIfAborted();
        if (isRefusedCall(e)) return reject(`${CALL_FAILED} ${externalContent(e.message)}`);
        logger.warn({ err: loggableError(e), serverId: opts.server.id }, "mcp tool call threw");
        throw new McpCallError(e);
      }
      return serializeCallToolResult(result);
    },
  };
}

/** `describeMcpPoolError` with what the server or its spawn said enveloped. */
function poolFailure(error: McpPoolError): string {
  return match(error)
    .with(
      { code: "server_unhealthy" },
      ({ lastError }) => `MCP server is unhealthy: ${externalContent(lastError)}`,
    )
    .with(
      { code: "connect_failed" },
      (e) => `could not connect to the MCP server: ${externalContent(describeError(e.error))}`,
    )
    .with({ code: P.union("server_not_found", "evicted", "pool_closed") }, describeMcpPoolError)
    .exhaustive();
}

const CALL_FAILED = "the MCP call failed:";

/**
 * A call that ended in a throw. The model reads a throw's message, and the
 * SDK's can quote the server: its JSON-RPC error, an HTTP body.
 */
class McpCallError extends Error {
  constructor(cause: unknown) {
    super(`${CALL_FAILED} ${externalContent(describeError(cause))}`, { cause });
    this.name = "McpCallError";
  }
}

/**
 * JSON-RPC codes that mean the server refused this call rather than the
 * connection failing: arguments it rejects, a tool it doesn't know, and the
 * SDK's per-call request timeout. A closed connection or a server-internal
 * error stays a throw.
 */
const REFUSED_CALL_CODES: ReadonlySet<number> = new Set([
  ErrorCode.InvalidParams,
  ErrorCode.MethodNotFound,
  ErrorCode.RequestTimeout,
]);

function isRefusedCall(e: unknown): e is McpError {
  return e instanceof McpError && REFUSED_CALL_CODES.has(e.code);
}

function descriptorToJsonSchema(descriptor: McpToolDescriptor): JsonSchema {
  // MCP tool input schemas are always JSON-Schema objects per the spec.
  // The descriptor shape preserves whatever fields the server declared
  // (properties, required, additionalProperties, etc.) — we just enforce
  // the type discriminator.
  const schema = descriptor.inputSchema;
  // The cast is structurally safe: `JsonSchema` is `{ type: "object";
  // [k: string]: unknown }`, the spread provides the index signature, and
  // the explicit `type: "object"` after the spread guarantees the literal
  // discriminator (TypeScript can't narrow the spread's index-signature
  // value back to the literal). Refactoring to a type guard would buy
  // nothing — the runtime invariant is the same.
  return { ...schema, type: "object" } as JsonSchema;
}

/** The parts of an MCP `CallToolResult` the adapter reads; other fields pass through. */
const CallToolResultSchema = z.object({
  content: z.array(z.looseObject({ type: z.unknown(), text: z.unknown() })).optional(),
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
});

/**
 * Convert an MCP `CallToolResult` to the agent loop's tool outcome. A result
 * flagged `isError` is the server rejecting the call, and rejects it.
 */
function serializeCallToolResult(result: unknown): ToolOutcome {
  const r = CallToolResultSchema.parse(result ?? {});

  if (r.isError) {
    const text = (r.content ?? [])
      .map((c) => (typeof c.text === "string" ? c.text : ""))
      .join("\n")
      .trim();
    return reject(
      text
        ? `the MCP tool reported an error: ${externalContent(text)}`
        : "MCP tool reported isError without textual content",
    );
  }

  const textParts = (r.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .filter((t) => typeof t === "string");

  if (textParts.length > 0) return ok(externalContent(textParts.join("\n")));
  if (r.structuredContent !== undefined) {
    return ok(externalContent(JSON.stringify(r.structuredContent)));
  }
  // TODO(phase-e): when MCP resources / image / audio content support lands,
  // route non-text content blocks through the LLM provider's native typed
  // ContentBlock instead of JSON-stringifying them here. This fallback is
  // intentionally lossy — the LLM gets the raw block array as JSON, which
  // is deterministic + safe but not useful for vision-style content.
  // Phase A unblocks dispatch; Phase E surfaces the rich types properly.
  if (r.content && r.content.length > 0) {
    return ok(externalContent(JSON.stringify(r.content)));
  }
  return ok("");
}
