/** Tool servers in tests. */

import type { McpRegistry } from "../mcp/registry.js";

/** Approve a tool that waits for its first approval, as `/mcp approve <server> <tool>` does. */
export async function approvePinnedTool(
  registry: Pick<McpRegistry, "approveToolOrAsk">,
  serverId: string,
  toolName: string,
): Promise<void> {
  const { kind } = await registry.approveToolOrAsk(serverId, toolName);
  if (kind !== "approved") throw new Error(`approving ${toolName} came to ${kind}`);
}
