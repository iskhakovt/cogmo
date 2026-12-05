/**
 * A workflow interceptor for the lane's failure tests, keyed on the child's
 * workflow id: one ending `:timeout-child` starts with a one-second execution
 * timeout, and one ending `:lane-error` fails to start with an error that is
 * no child's failure.
 */

import type { WorkflowInterceptorsFactory } from "@temporalio/workflow";

export const interceptors: WorkflowInterceptorsFactory = () => ({
  outbound: [
    {
      startChildWorkflowExecution(input, next) {
        const { workflowId } = input.options;
        if (workflowId.endsWith(":lane-error")) {
          throw new Error(`fault interceptor: not starting ${workflowId}`);
        }
        if (workflowId.endsWith(":timeout-child")) {
          return next({ ...input, options: { ...input.options, workflowExecutionTimeout: "1s" } });
        }
        return next(input);
      },
    },
  ],
});
