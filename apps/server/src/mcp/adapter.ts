import {
  type CallToolResult,
  CallToolResultSchema,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { externalContent } from "../agent/envelope.js";
import { reject, type ToolCallContext, type ToolOutcome, type ToolSpec } from "../agent/tools.js";
import type { JsonSchema } from "../llm/types.js";
import { logger } from "../logger.js";
import { describeError } from "../util/describe-error.js";
import { loggableError } from "../util/loggable-error.js";
import type { McpConnection } from "./client/client.js";
import type { McpConnectionPool } from "./client/pool.js";
import {
  composeMcpToolName,
  type McpServer,
  type PinnedToolSnapshot,
  type ToolSchemaSnapshot,
} from "./config.js";
import { describeMcpPoolError, type McpPoolError, type McpSessionEnded } from "./errors.js";
import type { DefinitionVerdict } from "./tool-definitions.js";

export interface McpToolAdapterOptions {
  server: McpServer;
  /** The approved definition, which the model is offered. */
  pin: PinnedToolSnapshot;
  /** Whether the server still lists the definition the owner approved. The call's signal cancels the check. */
  checkDefinition(
    connection: McpConnection,
    ctx: ToolCallContext | undefined,
  ): Promise<Result<DefinitionVerdict, McpSessionEnded>>;
  pool: McpConnectionPool;
  /** Per-call timeout in ms, passed straight through to the SDK. */
  timeoutMs: number;
}

/**
 * Wrap an MCP tool descriptor as a `ToolSpec` the agent loop dispatches
 * through. A call goes through its conversation's own session with the server;
 * one with no conversation gets a session for itself alone, and only while the
 * server still lists the approved definition. It reaches an
 * external system whose effect is unknown, so it is retried by no attempt
 * (`retry: "once"`). All the server wrote, errors included, reaches the model
 * as external content (design/agents.md → Content from Outside).
 */
export function mcpDescriptorToToolSpec(opts: McpToolAdapterOptions): ToolSpec {
  return {
    name: composeMcpToolName(opts.server.name, opts.pin.toolName),
    description: opts.pin.schemaSnapshot.description,
    inputSchema: toJsonSchema(opts.pin.schemaSnapshot),
    // Retry once: the server's effect is unknown and the contract has no key slot.
    retry: "once",
    requires: "any_turn",
    handler: async (input, _service, ctx) => {
      const called = await opts.pool.withSession(
        opts.server.id,
        ctx?.conversationId ?? Symbol("a call with no conversation"),
        async (connection, { repeated }) => {
          const outcome = await callTool(opts, connection, input, ctx);
          return repeated ? outcome.map(inNewSession) : outcome;
        },
      );
      return called.isOk() ? called.value : reject(poolFailure(called.error));
    },
  };
}

async function callTool(
  opts: McpToolAdapterOptions,
  connection: McpConnection,
  input: Record<string, unknown>,
  ctx: ToolCallContext | undefined,
): Promise<Result<ToolOutcome, McpSessionEnded>> {
  const refused = await refusedDefinition(opts, connection, ctx);
  if (refused.isErr()) return err(refused.error);
  if (refused.value !== null) return ok(reject(refused.value));
  ctx?.signal.throwIfAborted();
  let result: Result<unknown, McpSessionEnded>;
  try {
    result = await connection.callTool(opts.pin.toolName, input, {
      timeoutMs: opts.timeoutMs,
      ...(ctx !== undefined && { signal: ctx.signal }),
    });
  } catch (e) {
    // The SDK rejects an aborted call with the timeout's code, so a
    // cancelled call is told apart by its signal and throws its abort.
    ctx?.signal.throwIfAborted();
    if (isRefusedCall(e)) {
      return ok(reject(`${CALL_FAILED} ${externalContent(e.message)}`));
    }
    logger.warn({ err: loggableError(e), serverId: opts.server.id }, "mcp tool call threw");
    throw new McpCallError(e);
  }
  return result.map(serializeCallToolResult);
}

/** Why the tool can't be called under its current definition; null when it can. */
async function refusedDefinition(
  { checkDefinition, server, pin }: McpToolAdapterOptions,
  connection: McpConnection,
  ctx: ToolCallContext | undefined,
): Promise<Result<string | null, McpSessionEnded>> {
  let verdict: Result<DefinitionVerdict, McpSessionEnded>;
  try {
    verdict = await checkDefinition(connection, ctx);
  } catch (e) {
    ctx?.signal.throwIfAborted();
    logger.warn({ err: loggableError(e), serverId: server.id }, "listing MCP tools failed");
    return ok(
      `the tool did not run: Cogmo couldn't check that its definition is still the approved one: ${externalContent(describeError(e))}`,
    );
  }
  return verdict.map((v) =>
    match(v)
      .with("approved", () => null)
      .with(
        "changed",
        () =>
          `the tool did not run: this is no longer the definition your user approved. Tell your user, who can see what changed and approve it with /mcp approve ${server.name} ${pin.toolName}. The server's other tools still work.`,
      )
      .with(
        "unrecorded",
        () =>
          "the tool did not run: Cogmo couldn't read whether your user approved it. That is a problem in Cogmo, not in the server or your call.",
      )
      .with("withdrawn", () => "the tool did not run: your user no longer allows it")
      .with(
        "gone",
        () =>
          "the tool did not run: the MCP server no longer lists it with a definition Cogmo can store",
      )
      .exhaustive(),
  );
}

/**
 * The outcome of a call sent again because the server had ended the session.
 * Its success would otherwise hide that the state earlier calls set, such as a
 * selected project or a login, may not have been there when it ran. A server
 * that keeps nothing by session has lost nothing, so the note claims no loss.
 */
function inNewSession(outcome: ToolOutcome): ToolOutcome {
  const note =
    "\nThe MCP server had ended its session with this conversation, so this call was sent again in a new one. What earlier calls set up in the old one, such as open pages, logins or selections, may be gone.";
  return outcome
    .map((text) => `${text}${note}`)
    .mapErr(({ message }) => ({ message: `${message}${note}` }));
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
    .with(
      { code: "session_ended" },
      (e) =>
        `${CALL_FAILED} the server answered 404, as if it had ended the session, and again in a new session: ${externalContent(describeError(e.error))}`,
    )
    .with(
      {
        code: P.union(
          "server_not_found",
          "untrusted_stdio",
          "at_capacity",
          "evicted",
          "pool_closed",
        ),
      },
      describeMcpPoolError,
    )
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

function toJsonSchema({ inputSchema }: ToolSchemaSnapshot): JsonSchema {
  // MCP tool input schemas are always JSON-Schema objects per the spec.
  // The snapshot preserves whatever fields the server declared
  // (properties, required, additionalProperties, etc.) — we just enforce
  // the type discriminator.
  // The cast is structurally safe: `JsonSchema` is `{ type: "object";
  // [k: string]: unknown }`, the spread provides the index signature, and
  // the explicit `type: "object"` after the spread guarantees the literal
  // discriminator (TypeScript can't narrow the spread's index-signature
  // value back to the literal). Refactoring to a type guard would buy
  // nothing — the runtime invariant is the same.
  return { ...inputSchema, type: "object" } as JsonSchema;
}

type McpContentBlock = CallToolResult["content"][number];

/** What a block says to the model and, for bytes the model can't be given, their kind. */
interface ReadBlock {
  text: string;
  unseen: "image" | "audio" | "file" | null;
}

/**
 * Convert an MCP `CallToolResult` to the agent loop's tool outcome. A result
 * flagged `isError` is the server rejecting the call, and rejects it. The
 * bytes of an image, audio or file reach neither the model nor the user: the
 * result names them, and says so after the envelope, in Cogmo's words.
 */
function serializeCallToolResult(result: unknown): ToolOutcome {
  const { content, structuredContent, isError } = CallToolResultSchema.parse(result ?? {});
  const inline = inlineContentOf(content);
  const blocks = content.map((block) => readBlock(block, inline));
  const lines = blocks.map((block) => block.text);
  // A server should repeat its structured output as text, so it is read only
  // when there is none. A text block passes as the server wrote it.
  if (structuredContent !== undefined && !content.some((block) => block.type === "text")) {
    lines.push(
      JSON.stringify(structuredContent, (_key, value: unknown) =>
        typeof value === "string" ? withoutInlineContent(value, inline) : value,
      ),
    );
  }
  const text = lines.join("\n");
  const unseen = describeUnseen(blocks.map((block) => block.unseen).filter((k) => k !== null));

  if (isError) {
    return reject(
      text.trim()
        ? `the MCP tool reported an error: ${externalContent(text.trim())}${unseen}`
        : "MCP tool reported isError without textual content",
    );
  }
  return ok(lines.length === 0 ? "" : `${externalContent(text)}${unseen}`);
}

function readBlock(block: McpContentBlock, inline: InlineContent): ReadBlock {
  return match(block)
    .returnType<ReadBlock>()
    .with({ type: "text" }, ({ text }) => ({ text, unseen: null }))
    .with({ type: P.union("image", "audio") }, ({ type, mimeType, data }) => ({
      text: label(type, [mimeType, base64Size(data)]),
      unseen: type,
    }))
    .with({ type: "resource_link" }, ({ name, title, uri, mimeType, description }) => ({
      text: [
        label("link", [withoutInlineContent(title ?? name, inline), shownUri(uri), mimeType]),
        description,
      ]
        .filter((line) => line !== undefined)
        .join("\n"),
      unseen: null,
    }))
    .with({ type: "resource" }, ({ resource }) =>
      "text" in resource
        ? {
            text: `${label("resource", [shownUri(resource.uri)])}\n${resource.text}`,
            unseen: null,
          }
        : {
            text: label("file", [
              shownUri(resource.uri),
              resource.mimeType,
              base64Size(resource.blob),
            ]),
            unseen: "file",
          },
    )
    .exhaustive();
}

function label(kind: string, facts: ReadonlyArray<string | undefined>): string {
  return `[${kind}: ${facts.filter((fact) => fact !== undefined).join(", ")}]`;
}

/** An address; a `data:` one holds the content itself, so only its media type is shown. */
function shownUri(uri: string): string {
  return /^data:/i.test(uri) ? `${uri.split(",", 1)[0]?.slice(0, 100)},…` : uri;
}

/** Text that starts with a `data:` URI: its header, and all that follows the comma. */
const DATA_URI = /^data:((?:[\w.+-]+\/[\w.+-]+)?(?:;\s?[^,;\s]+)*),(.+)$/is;

/** What a result's blocks carry in themselves, for telling where its text repeats it. */
interface InlineContent {
  /** The `data:` addresses. */
  uris: ReadonlySet<string>;
  /** The base64 of blocks and addresses, as {@link bareBase64}. */
  bytes: ReadonlySet<string>;
}

function inlineContentOf(content: ReadonlyArray<McpContentBlock>): InlineContent {
  const uris = content.map(addressOf).filter((uri) => /^data:/i.test(uri));
  const bytes = [...content.map(bytesOf), ...uris.map(base64In)].map(bareBase64);
  return { uris: new Set(uris), bytes: new Set(bytes.filter((data) => data !== "")) };
}

/**
 * Text that is a copy of what a block carries, or one `data:` URI, without
 * that content. Other text is kept.
 */
function withoutInlineContent(text: string, inline: InlineContent): string {
  if (inline.uris.has(text)) return shownUri(text);
  if (inline.bytes.has(bareBase64(text))) return "…";
  const [, header, content] = DATA_URI.exec(text) ?? [];
  if (header === undefined || content === undefined) return text;
  const whole = /^\S+$/.test(content) || (isBase64(header) && isWrappedBase64(content));
  return whole ? shownUri(text) : text;
}

function isBase64(header: string): boolean {
  return /;\s?base64$/i.test(header);
}

/** The base64 in a `data:` URI, empty for one that holds none. */
function base64In(uri: string): string {
  const [, header, content] = DATA_URI.exec(uri) ?? [];
  return header !== undefined && content !== undefined && isBase64(header) ? content : "";
}

/** Base64 an encoder may have broken into lines, with nothing else beside it. */
function isWrappedBase64(text: string): boolean {
  const bare = bareBase64(text);
  return (
    /^[\w+/]+$/.test(bare) &&
    // No bytes encode to a length one over a multiple of four.
    bare.length % 4 !== 1 &&
    text.split(/[\r\n]+/).every((line) => !/\s/.test(line.trim()))
  );
}

/** Base64 without what an encoder may vary: line breaks, padding and the URL-safe alphabet. */
function bareBase64(text: string): string {
  return text
    .replace(/\s+/g, "")
    .replace(/={1,2}$/, "")
    .replaceAll("-", "+")
    .replaceAll("_", "/");
}

/** The base64 a block carries, empty for one that carries none. */
function bytesOf(block: McpContentBlock): string {
  if (block.type === "image" || block.type === "audio") return block.data;
  return block.type === "resource" && "blob" in block.resource ? block.resource.blob : "";
}

/** The address of a link or an embedded resource, empty for another block. */
function addressOf(block: McpContentBlock): string {
  if (block.type === "resource_link") return block.uri;
  return block.type === "resource" ? block.resource.uri : "";
}

function base64Size(data: string): string {
  return `${Math.ceil(Buffer.from(data, "base64").length / 1000)} kB`;
}

/** Cogmo's own sentence on what the model was not given, empty when it was given all. */
function describeUnseen(kinds: ReadonlyArray<"image" | "audio" | "file">): string {
  if (kinds.length === 0) return "";
  const names = R.unique(kinds).map((kind) =>
    kind !== "audio" && kinds.filter((k) => k === kind).length > 1 ? `${kind}s` : kind,
  );
  const list = new Intl.ListFormat("en").format(names);
  return `\nCogmo can't show you the ${list} above, and hasn't sent ${kinds.length === 1 ? "it" : "them"} to your user.`;
}
