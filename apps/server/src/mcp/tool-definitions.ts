import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { loggableError } from "../util/loggable-error.js";
import { pinnedTools } from "./approval.js";
import type { McpConnection } from "./client/client.js";
import type { McpServer, PinnedToolSnapshot } from "./config.js";
import type { McpSessionEnded } from "./errors.js";
import type { McpStore } from "./store/index.js";

/** Whether the owner approved the definition a server lists now. */
export type DefinitionVerdict =
  | "approved"
  /** Another definition than the approved one, or one that waits for approval. */
  | "changed"
  /** The owner rejected the tool, or its server is gone. */
  | "withdrawn"
  /** The database couldn't be read or written, so nothing is known of the approval. */
  | "unrecorded"
  /** The server no longer lists the tool, or lists a definition that can't be stored. */
  | "gone";

/** Tools a server listed under another definition than the one approved. */
export interface ToolApprovalsWithdrawn {
  serverName: string;
  tools: ReadonlyArray<string>;
  /** The conversation whose call found it; absent for a call with none. */
  conversationId?: string;
}

export interface DefinitionCheckDeps {
  store: Pick<McpStore, "recordToolChanges" | "getToolPin">;
  runInTx: Transactor;
  /** For each page of the listing. */
  timeoutMs: number;
  /** Told of each tool once per approval it loses. Not waited for. */
  onApprovalsWithdrawn: (withdrawn: ToolApprovalsWithdrawn) => void;
}

/** How often a listing starts over because the server announced a change during it. */
const MAX_LISTINGS = 3;

export interface DefinitionCheckArgs {
  server: Pick<McpServer, "id" | "name">;
  toolName: string;
  signal?: AbortSignal;
  conversationId?: string;
}

/**
 * List the server's tools and hold them against their pins, before a call of
 * `toolName` (design/integrations/mcp.md → Schema pins). Every approved tool
 * listed under another definition goes back to `pending`, called or not.
 * Throws what a failed listing throws; `signal` cancels the listing.
 */
export async function checkToolDefinition(
  deps: DefinitionCheckDeps,
  connection: McpConnection,
  { server, toolName, signal, conversationId }: DefinitionCheckArgs,
): Promise<Result<DefinitionVerdict, McpSessionEnded>> {
  const listed = await listSettled(connection, {
    timeoutMs: deps.timeoutMs,
    ...(signal !== undefined && { signal }),
  });
  if (listed.isErr()) return err(listed.error);
  const recorded = await record(deps, server.id, toolName, listed.value);
  if (recorded === null) return ok("unrecorded");
  const { withdrawn, pin } = recorded;
  if (withdrawn.length > 0) {
    logger.warn(
      { serverId: server.id, tools: withdrawn },
      "MCP tools changed; each waits for approval",
    );
    deps.onApprovalsWithdrawn({
      serverName: server.name,
      tools: withdrawn,
      ...(conversationId !== undefined && { conversationId }),
    });
  }
  const current = listed.value.find((tool) => tool.toolName === toolName);
  if (current === undefined) return ok("gone");
  if (pin === undefined || pin.approvalStatus === "rejected") return ok("withdrawn");
  const approved = pin.approvalStatus === "approved" && pin.schemaHash === current.schemaHash;
  return ok(approved ? "approved" : "changed");
}

/**
 * Pins what changed and reads the called tool's pin; null when the database
 * failed. Its error quotes the definitions it was given, so it goes to the log,
 * reduced, and never to the model.
 */
async function record(
  deps: DefinitionCheckDeps,
  serverId: string,
  toolName: string,
  listed: ReadonlyArray<PinnedToolSnapshot>,
) {
  try {
    return await deps.runInTx(async (tx) => ({
      withdrawn: await deps.store.recordToolChanges(tx, serverId, listed),
      pin: await deps.store.getToolPin(tx, serverId, toolName),
    }));
  } catch (e) {
    logger.error({ err: loggableError(e), serverId }, "recording changed MCP tools failed");
    return null;
  }
}

/** The server's tools as a listing gives them that no announced change fell into. */
async function listSettled(
  connection: McpConnection,
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<Result<ReadonlyArray<PinnedToolSnapshot>, McpSessionEnded>> {
  let announced = 0;
  const unsubscribe = connection.onToolsChanged(() => {
    announced += 1;
  });
  try {
    for (let listing = 0; listing < MAX_LISTINGS; listing += 1) {
      const before = announced;
      const listed = await connection.listTools(opts);
      if (listed.isErr() || announced === before) {
        return listed.map(pinnedTools);
      }
    }
  } finally {
    unsubscribe();
  }
  throw new Error(`the server changed its tools during each of ${MAX_LISTINGS} listings`);
}
