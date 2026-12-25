/**
 * A workflow interceptor for the flow layer's failure tests, keyed on
 * workflow ids:
 * - a child ending `:timeout-child` starts with a one-second execution
 *   timeout, and one ending `:lane-error` fails to start with an error that
 *   is no child's failure;
 * - a lane whose id contains `alarm-fails` gets a failed `laneAlarm`;
 * - a window whose id contains `slow-fire` holds `startRun` for a second, so
 *   the test can signal it while it fires;
 * - a workflow whose id contains `fast-retry` retries its activities after
 *   100 ms, so a test spends seconds on a production retry policy;
 * - a workflow whose id contains `fast-timers` has its timers run 10,000 times
 *   as fast, so a wait of hours takes under a second.
 */

import { RetryState } from "@temporalio/common";
import {
  ActivityFailure,
  ApplicationFailure,
  sleep,
  type WorkflowInterceptorsFactory,
  workflowInfo,
} from "@temporalio/workflow";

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
      startTimer(input, next) {
        if (!workflowInfo().workflowId.includes("fast-timers")) return next(input);
        return next({ ...input, durationMs: Math.ceil(input.durationMs / 10_000) });
      },
      async scheduleActivity(input, next) {
        const { workflowId } = workflowInfo();
        if (input.activityType === "laneAlarm" && workflowId.includes("alarm-fails")) {
          throw new ActivityFailure(
            "fault interceptor: alarm failed",
            "laneAlarm",
            String(input.seq),
            RetryState.MAXIMUM_ATTEMPTS_REACHED,
            "fault-interceptor",
            ApplicationFailure.create({ message: "alarm sink down" }),
          );
        }
        if (input.activityType === "startRun" && workflowId.includes("slow-fire")) {
          await sleep(1_000);
        }
        if (workflowId.includes("fast-retry")) {
          const options = { ...input.options };
          options.retry = { ...options.retry, initialInterval: "100ms" };
          return next({ ...input, options });
        }
        return next(input);
      },
    },
  ],
});
