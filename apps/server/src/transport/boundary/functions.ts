/** The boundary hold's Temporal functions (design/transport/sessions.md → Boundary Hold). */

import { defineFunction, type RegisteredFunction } from "../../temporal/flow/define.js";

export function boundaryFunctions(): RegisteredFunction[] {
  return [
    // A one-shot waiter: one run per hold, cancelled by the hold's resolution.
    defineFunction({
      id: "boundary-waiter",
      trigger: "conversation/boundary/pending",
      workflowType: "boundaryWaiterWorkflow",
      idempotency: (event) => event.data.boundaryId,
      cancelOn: { event: "conversation/boundary/resolved", key: (data) => data.boundaryId },
    }),
    defineFunction({
      id: "boundary-janitor",
      workflowType: "boundaryJanitorWorkflow",
      cron: { schedule: "* * * * *", paused: false },
    }),
    // One function for every channel: the activity edits through the channel the event names.
    defineFunction({
      id: "boundary-prompt-edit",
      trigger: "conversation/boundary/resolved",
      workflowType: "boundaryPromptEditWorkflow",
    }),
  ];
}
