/**
 * Tell the owner that tools they approved changed, in the chats of the
 * conversation whose call found it (design/integrations/mcp.md → Schema
 * pins). A scheduled turn or a pipeline stage has nobody reading the model's
 * answer, which is otherwise the only place that says so.
 */

import { randomUUID } from "node:crypto";
import type { ToolApprovalsWithdrawn } from "../mcp/tool-definitions.js";
import { type PostNoticeDeps, postNotice } from "./post-notice.js";

export async function tellWithdrawnApprovals(
  deps: PostNoticeDeps,
  withdrawn: ToolApprovalsWithdrawn,
): Promise<void> {
  const { conversationId } = withdrawn;
  if (conversationId === undefined) return;
  const text = withdrawnApprovalsNotice(withdrawn);
  // A key of this call's own: an approval is lost once, and nothing tells of it again.
  const key = `approvals-withdrawn:${randomUUID()}`;
  await postNotice(
    deps,
    { kind: "approvals_withdrawn", key },
    {
      conversationId,
      text,
      about: null,
      actionFor: (platformAddress) => ({ kind: "post_notice" as const, platformAddress, text }),
      ids: { conversationId },
    },
  );
}

/** It names the tools as the owner approved them, and quotes nothing the server says now. */
function withdrawnApprovalsNotice({ serverName, tools }: ToolApprovalsWithdrawn): string {
  const [what, them] = tools.length === 1 ? ["a tool", "it"] : [`${tools.length} tools`, "them"];
  return [
    `The MCP server "${serverName}" changed ${what} you approved, so Cogmo won't call ${them} until you approve the change. To see it:`,
    ...tools.map((tool) => `/mcp approve ${serverName} ${tool}`),
    "The server's other tools still work.",
  ].join("\n");
}
