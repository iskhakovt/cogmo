/**
 * A workflow interceptor for the buffered-signal tests: when a lane's, a
 * window's or the test entity's activation ends with a completion or a
 * continue-as-new, it calls the `hold` sink. The worker awaits sink calls before it sends the activation's
 * commands, so the test holds that workflow task in flight for as long as the
 * sink takes.
 */

import {
  proxySinks,
  type Sinks,
  type WorkflowInterceptorsFactory,
  workflowInfo,
} from "@temporalio/workflow";

export type ClosingCommand = "complete" | "continue_as_new";

export interface HoldSinks extends Sinks {
  hold: { closing(command: ClosingCommand): void };
}

const { hold } = proxySinks<HoldSinks>();

const HELD = new Set(["laneWorkflow", "debounceWindowWorkflow", "testEntityWorkflow"]);

export const interceptors: WorkflowInterceptorsFactory = () => ({
  internals: [
    {
      concludeActivation(input, next) {
        if (HELD.has(workflowInfo().workflowType)) {
          if (input.commands.some((command) => command.completeWorkflowExecution)) {
            hold.closing("complete");
          }
          if (input.commands.some((command) => command.continueAsNewWorkflowExecution)) {
            hold.closing("continue_as_new");
          }
        }
        return next(input);
      },
    },
  ],
});
