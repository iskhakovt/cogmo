/** Mark a tool server private (`cogmo mcp private`, design/integrations/mcp.md → Private servers). */

import { err, ok, type Result } from "neverthrow";
import type { AgentStore, Profile } from "../agent/store/index.js";
import { namesServer, profileToolMatcher } from "../agent/tool-matchers.js";
import type { Transactor } from "../db/index.js";
import { composeMcpToolName, type McpServer, secretNamesOf } from "./config.js";
import type { McpStore } from "./store/index.js";

/** No server has the name; `known` are those there are. */
export interface UnknownServer {
  kind: "unknown_server";
  known: ReadonlyArray<string>;
}

export interface MarkServerPrivateDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listProfiles">;
  mcpStore: Pick<McpStore, "listServers" | "getToolPins" | "markServerPrivate">;
}

export interface ServerMarked {
  /** The server as it was before this call. */
  server: McpServer;
  /** False when it was private already. */
  marked: boolean;
  /** Private profiles whose tool set names the server. */
  offeredTo: ReadonlyArray<Profile>;
  /** Profiles whose tool set matches its tools, or names it, but which aren't private. */
  withheldFrom: ReadonlyArray<Profile>;
  /** Servers that aren't private and name one of its secrets, so they reach what it opens. */
  sharingSecrets: ReadonlyArray<McpServer>;
}

/** `userId` is whose profiles are reported on, beside the org's. */
export async function markServerPrivate(
  deps: MarkServerPrivateDeps,
  args: { userId: string; name: string },
): Promise<Result<ServerMarked, UnknownServer>> {
  return deps.runInTx(async (tx) => {
    const servers = await deps.mcpStore.listServers(tx);
    const server = servers.find((s) => s.name === args.name);
    if (server === undefined) {
      return err({ kind: "unknown_server", known: servers.map((s) => s.name) });
    }
    const marked = await deps.mcpStore.markServerPrivate(tx, server.id);
    const pins = await deps.mcpStore.getToolPins(tx, server.id);
    const tools = pins.map((pin) => composeMcpToolName(server.name, pin.toolName));
    const reaching = (await deps.agentStore.listProfiles(tx, args.userId)).filter((profile) => {
      const offers = profileToolMatcher(profile);
      return namesServer(profile.toolSet, server.name) || tools.some((t) => offers(t, "mcp"));
    });
    const secrets = new Set(secretNamesOf(server.config));
    return ok({
      server,
      marked,
      offeredTo: reaching.filter((profile) => profile.private),
      withheldFrom: reaching.filter((profile) => !profile.private),
      sharingSecrets: servers.filter(
        (s) =>
          s.id !== server.id && !s.private && secretNamesOf(s.config).some((n) => secrets.has(n)),
      ),
    });
  });
}
