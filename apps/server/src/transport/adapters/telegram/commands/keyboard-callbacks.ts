/** A tap on the changed-tool keyboard, as what the adapter writes back. */

import { match, P } from "ts-pattern";
import type { McpToolTap } from "../../../../mcp/tool-keyboard.js";
import type { Transport } from "../../../transport.js";
import { showsToolChangeWhole } from "./mcp.js";
import { errorMessage } from "./reply.js";

/** A tap on Approve under what changed in an MCP tool. The message keeps the change it showed. */
export async function handleMcpToolTap(
  transport: Transport,
  tap: McpToolTap,
  tapperPlatformHandle: string,
): Promise<{ toast: string; clearKeyboard: boolean }> {
  const res = await transport.mcp.approveTool(tapperPlatformHandle, tap, showsToolChangeWhole);
  return res.match(
    ({ toolName }) => ({ toast: `Tool "${toolName}" approved.`, clearKeyboard: true }),
    (error) => ({
      toast: errorMessage(error),
      clearKeyboard: match(error)
        .with({ code: P.union("access_denied", "identity_rejected", "mcp_disabled") }, () => false)
        .otherwise(() => true),
    }),
  );
}
