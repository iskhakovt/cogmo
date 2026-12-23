/**
 * `boundary-prompt-edit`: rewrites a resolved hold's prompt to its outcome on
 * the channel that posted it (design/transport/sessions.md → Prompt cleanup on
 * resolution). Best-effort and tried once: a failed edit leaves the prompt's
 * text, and the resolution stands.
 */

import { proxyActivities } from "@temporalio/workflow";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { ChannelActionResult } from "../channel-actions.js";
import type { BoundaryActivities } from "./activities.js";

const { editBoundaryPrompt } = proxyActivities<BoundaryActivities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 1 },
});

export async function boundaryPromptEditWorkflow(
  event: FlowEventOf<"conversation/boundary/resolved">,
): Promise<ChannelActionResult<"edit_boundary_prompt">> {
  return editBoundaryPrompt(event.data);
}
