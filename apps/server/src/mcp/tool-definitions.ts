import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { pinnedTool } from "./approval.js";
import type { McpConnection } from "./client/client.js";
import type { PinnedToolSnapshot } from "./config.js";
import type { McpSessionEnded } from "./errors.js";
import type { McpStore } from "./store/index.js";

/** Whether the owner approved the definition a server lists now. */
export type DefinitionVerdict =
  | "approved"
  /** Another definition than the approved one, or one that waits for approval. */
  | "changed"
  /** The owner rejected the tool, or its server is gone. */
  | "withdrawn"
  /** The server no longer lists the tool. */
  | "gone";

export interface DefinitionCheckDeps {
  store: Pick<McpStore, "recordToolChanges" | "getToolPin">;
  runInTx: Transactor;
  /** For each page of the listing. */
  timeoutMs: number;
}

/** How often a listing starts over because the server announced a change during it. */
const MAX_LISTINGS = 3;

/**
 * List the server's tools and hold them against their pins, before a call of
 * `toolName` (design/integrations/mcp.md → Schema pins). Every approved tool
 * listed under another definition goes back to `pending`, called or not.
 * Throws what a failed listing throws.
 */
export async function checkToolDefinition(
  deps: DefinitionCheckDeps,
  connection: McpConnection,
  { serverId, toolName }: { serverId: string; toolName: string },
): Promise<Result<DefinitionVerdict, McpSessionEnded>> {
  const listed = await listSettled(connection, deps.timeoutMs);
  if (listed.isErr()) return err(listed.error);
  const { changed, pin } = await deps.runInTx(async (tx) => ({
    changed: await deps.store.recordToolChanges(tx, serverId, listed.value),
    pin: await deps.store.getToolPin(tx, serverId, toolName),
  }));
  if (changed.length > 0) {
    logger.warn(
      { serverId, tools: changed },
      "MCP tools changed since they were approved; each waits for approval again",
    );
  }
  const current = listed.value.find((tool) => tool.toolName === toolName);
  if (current === undefined) return ok("gone");
  if (pin === undefined || pin.approvalStatus === "rejected") return ok("withdrawn");
  const approved = pin.approvalStatus === "approved" && pin.schemaHash === current.schemaHash;
  return ok(approved ? "approved" : "changed");
}

/** The server's tools as a listing gives them that no announced change fell into. */
async function listSettled(
  connection: McpConnection,
  timeoutMs: number,
): Promise<Result<ReadonlyArray<PinnedToolSnapshot>, McpSessionEnded>> {
  let announced = 0;
  const unsubscribe = connection.onToolsChanged(() => {
    announced += 1;
  });
  try {
    for (let listing = 0; listing < MAX_LISTINGS; listing += 1) {
      const before = announced;
      const listed = await connection.listTools({ timeoutMs });
      if (listed.isErr() || announced === before) {
        return listed.map((tools) => tools.map(pinnedTool));
      }
    }
  } finally {
    unsubscribe();
  }
  throw new Error(`the server changed its tools during each of ${MAX_LISTINGS} listings`);
}
