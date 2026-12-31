/**
 * The MCP client registry, started once and shared by handle-message and
 * every channel's Transport.
 */

import { env } from "../env.js";
import { HostRunner as McpHostRunner } from "../mcp/client/runner.js";
import { McpRegistryImpl, type McpRegistryOptions } from "../mcp/registry.js";
import type { CoreDeps } from "./stages.js";

/**
 * Single MCP registry shared by handle-message (per-turn `resolveTools`) and
 * every channel's Transport (admin `/mcp` operations). Constructed before
 * startChannels so one pool holds every session: a duplicate registry would
 * not see a server's removal, and would count its sessions apart.
 */
export async function startMcpRegistry(
  core: CoreDeps,
  onApprovalsWithdrawn: McpRegistryOptions["onApprovalsWithdrawn"],
): Promise<McpRegistryImpl> {
  const mcpRegistry = new McpRegistryImpl({
    store: core.mcpStore,
    secrets: core.secretsStore,
    runInTx: core.runInTx,
    runner: new McpHostRunner(),
    callTimeoutMs: env.MCP_CALL_TIMEOUT_MS,
    idleEvictionMs: env.MCP_IDLE_EVICTION_MS,
    maxSessionsPerServer: env.MCP_MAX_SESSIONS_PER_SERVER,
    toolBudget: env.MCP_TOOL_BUDGET,
    onApprovalsWithdrawn,
  });
  await mcpRegistry.start();
  return mcpRegistry;
}
