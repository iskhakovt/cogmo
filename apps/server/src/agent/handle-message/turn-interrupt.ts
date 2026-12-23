/**
 * The turn workflow's `turnInterrupt` signal (design/turn-workflow.md →
 * Controls), which `route-wake` sends a held turn after recording the
 * request to stop it.
 *
 * Workflow-safe: the workflow SDK's `defineSignal` only, so the workflow
 * bundle imports it.
 */

import { defineSignal } from "@temporalio/workflow";

/** No payload: it only wakes the run, which reads the request through `loadTurnFlags`. */
export const turnInterruptSignal = defineSignal<[]>("turnInterrupt");
