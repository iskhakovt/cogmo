/** Let a stdio server run (`cogmo mcp trust`, design/integrations/mcp.md → Trust model). */

import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../db/index.js";
import type { McpServer, StdioConfig } from "./config.js";
import type { UnknownServer } from "./mark-server-private.js";
import type { McpStore } from "./store/index.js";

export interface TrustServerDeps {
  runInTx: Transactor;
  mcpStore: Pick<McpStore, "listServers" | "trustServer">;
}

export interface ServerTrusted {
  /** The server as it was before this call. */
  server: McpServer;
  /** What it runs. */
  config: StdioConfig;
  /** False when it was trusted already. */
  trusted: boolean;
}

/** `not_stdio`: a server reached over HTTP runs nothing here to trust. */
export async function trustServer(
  deps: TrustServerDeps,
  name: string,
): Promise<Result<ServerTrusted, UnknownServer | { kind: "not_stdio" }>> {
  return deps.runInTx(async (tx) => {
    const servers = await deps.mcpStore.listServers(tx);
    const server = servers.find((s) => s.name === name);
    if (server === undefined) {
      return err({ kind: "unknown_server", known: servers.map((s) => s.name) });
    }
    const { config } = server;
    if (config.transport !== "stdio") return err({ kind: "not_stdio" });
    return ok({ server, config, trusted: await deps.mcpStore.trustServer(tx, server.id) });
  });
}
