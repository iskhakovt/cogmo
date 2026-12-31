import type { Result } from "neverthrow";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { pinnedTool } from "./approval.js";
import type { McpConnection } from "./client/client.js";
import type { PinnedToolSnapshot } from "./config.js";
import type { McpSessionEnded } from "./errors.js";
import type { McpStore } from "./store/index.js";

/** How the definition a server lists now compares with the approved one. */
export type DefinitionVerdict =
  | "current"
  /** Another definition, which waits for the owner's approval. */
  | "changed"
  /** The server no longer lists the tool. */
  | "gone";

type Listing = Result<ReadonlyMap<string, PinnedToolSnapshot>, McpSessionEnded>;

/**
 * Compares a tool's definition with its approved pin before each call
 * (design/integrations/mcp.md → Schema pins). A session's tools are listed on
 * its first call and again after the server announces a change.
 */
export class ToolDefinitions {
  #store: Pick<McpStore, "recordToolChanges">;
  #runInTx: Transactor;
  #timeoutMs: number;
  #sessions = new WeakMap<McpConnection, { listing: Promise<Listing> | null }>();

  constructor(opts: {
    store: Pick<McpStore, "recordToolChanges">;
    runInTx: Transactor;
    timeoutMs: number;
  }) {
    this.#store = opts.store;
    this.#runInTx = opts.runInTx;
    this.#timeoutMs = opts.timeoutMs;
  }

  /**
   * Compare one tool. When it changed, every approved tool that differs from
   * the listing goes back to `pending`. Throws what a failed listing throws.
   */
  async check(
    connection: McpConnection,
    pin: { serverId: string; toolName: string; schemaHash: string },
  ): Promise<Result<DefinitionVerdict, McpSessionEnded>> {
    const listed = await this.#list(connection);
    return listed.asyncMap(async (tools) => {
      const current = tools.get(pin.toolName);
      if (current === undefined) return "gone";
      if (current.schemaHash === pin.schemaHash) return "current";
      const changed = await this.#runInTx((tx) =>
        this.#store.recordToolChanges(tx, pin.serverId, [...tools.values()]),
      );
      if (changed.length > 0) {
        logger.warn(
          { serverId: pin.serverId, tools: changed },
          "MCP tools changed since they were approved; each waits for approval again",
        );
      }
      return "changed";
    });
  }

  async #list(connection: McpConnection): Promise<Listing> {
    const session = this.#sessionOf(connection);
    const listing = session.listing ?? listPinnable(connection, this.#timeoutMs);
    session.listing = listing;
    const forget = () => {
      if (session.listing === listing) session.listing = null;
    };
    try {
      const listed = await listing;
      if (listed.isErr()) forget();
      return listed;
    } catch (e) {
      forget();
      throw e;
    }
  }

  #sessionOf(connection: McpConnection): { listing: Promise<Listing> | null } {
    const known = this.#sessions.get(connection);
    if (known !== undefined) return known;
    const session = { listing: null };
    this.#sessions.set(connection, session);
    connection.onToolsChanged(() => {
      session.listing = null;
    });
    return session;
  }
}

async function listPinnable(connection: McpConnection, timeoutMs: number): Promise<Listing> {
  const listed = await connection.listTools({ timeoutMs });
  return listed.map((tools) => new Map(tools.map((tool) => [tool.name, pinnedTool(tool)])));
}
