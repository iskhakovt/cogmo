/** Show and approve a tool's change in the shell (`cogmo mcp approve`, design/integrations/mcp.md → Schema pins). */

import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../db/index.js";
import { describeToolChange } from "./approval.js";
import type { UnknownServer } from "./mark-server-private.js";
import type { McpStore } from "./store/index.js";

/**
 * The command that shows a tool's change, or approves the revision it printed.
 * The server chose the tool's name, so one that is more than a plain word is
 * quoted for the shell, and kept from reading as a flag.
 */
export function reviewToolChangeCommand(args: {
  serverName: string;
  toolName: string;
  revision?: string;
}): string {
  const { serverName, toolName, revision } = args;
  const flag = revision === undefined ? "" : ` --revision ${revision}`;
  const name = /^\w[\w.-]*$/.test(toolName)
    ? `${serverName} ${toolName}`
    : `-- ${serverName} '${toolName.replaceAll("'", "'\\''")}'`;
  return `cogmo mcp approve${flag} ${name}`;
}

export interface ReviewToolChangeDeps {
  runInTx: Transactor;
  mcpStore: Pick<McpStore, "listServers" | "getToolPin" | "approveTool">;
}

export type ToolChangeReview =
  | { kind: "approved" }
  /** What changed since the owner approved the tool, whole, and the hash of what it is now. */
  | { kind: "changed"; changes: ReadonlyArray<string>; schemaHash: string };

export type ReviewToolChangeError =
  | UnknownServer
  | { kind: "unknown_tool" }
  /** The tool was never approved, or is as it was approved. */
  | { kind: "nothing_changed" }
  /** `revision` isn't the definition the server lists now. */
  | { kind: "outdated_revision" };

/** With `revision`, the hash of a change shown before, approve that definition and no other. */
export async function reviewToolChange(
  deps: ReviewToolChangeDeps,
  args: { serverName: string; toolName: string; revision: string | undefined },
): Promise<Result<ToolChangeReview, ReviewToolChangeError>> {
  const { serverName, toolName, revision } = args;
  return deps.runInTx(async (tx) => {
    const servers = await deps.mcpStore.listServers(tx);
    const server = servers.find((s) => s.name === serverName);
    if (server === undefined) {
      return err({ kind: "unknown_server", known: servers.map((s) => s.name) });
    }
    const pin = await deps.mcpStore.getToolPin(tx, server.id, toolName);
    if (pin === undefined) return err({ kind: "unknown_tool" });
    const { approvedSnapshot, schemaSnapshot, schemaHash } = pin;
    const changes =
      approvedSnapshot === null ? [] : describeToolChange(approvedSnapshot, schemaSnapshot);
    if (changes.length === 0) return err({ kind: "nothing_changed" });
    if (revision === undefined) return ok({ kind: "changed", changes, schemaHash });
    if (revision !== schemaHash) return err({ kind: "outdated_revision" });
    await deps.mcpStore.approveTool(tx, { pinId: pin.id, revision });
    return ok({ kind: "approved" });
  });
}
