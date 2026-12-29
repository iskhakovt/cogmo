import type { Transaction } from "../db/index.js";
import { secretNamesOf } from "./config.js";
import type { McpStore } from "./store/index.js";

/**
 * Whether a private server's config names the secret `name`. A skill given it
 * could read the server's data itself, from any profile.
 */
export async function isPrivateServerSecret(
  tx: Transaction,
  mcpStore: Pick<McpStore, "listServers">,
  name: string,
): Promise<boolean> {
  const servers = await mcpStore.listServers(tx);
  return servers.some((server) => server.private && secretNamesOf(server.config).includes(name));
}
