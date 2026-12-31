import type { Transaction } from "../db/index.js";
import { type McpServer, secretNamesOf } from "./config.js";
import type { McpStore } from "./store/index.js";

type ServerList = Pick<McpStore, "listServers">;

/** The servers whose config names the secret `name`. */
export async function serversNamingSecret(
  tx: Transaction,
  mcpStore: ServerList,
  name: string,
): Promise<ReadonlyArray<McpServer>> {
  const servers = await mcpStore.listServers(tx);
  return servers.filter(({ config }) => secretNamesOf(config).includes(name));
}

/**
 * Whether a private server's config names the secret `name`. A skill given it
 * could read the server's data itself, from any profile.
 */
export async function isPrivateServerSecret(
  tx: Transaction,
  mcpStore: ServerList,
  name: string,
): Promise<boolean> {
  return (await serversNamingSecret(tx, mcpStore, name)).some((server) => server.private);
}
