/** Tool servers in tests. */

import type { McpRegistry } from "../mcp/registry.js";
import type { ToolApproval } from "../mcp/store/index.js";
import { expectDefined } from "./assertions.js";

/** Approve a tool as it is pinned now, as `/mcp approve <server> <tool>` does. */
export async function approvePinnedTool(
  registry: Pick<McpRegistry, "getTool" | "approveTool">,
  serverId: string,
  toolName: string,
): Promise<ToolApproval> {
  const pin = expectDefined(await registry.getTool(serverId, toolName), toolName);
  return registry.approveTool({ pinId: pin.id, revision: pin.schemaHash });
}
