/**
 * The coding runs on Temporal (design/coding-delegation.md → Functions and
 * units): the plan, execute and verify orchestrators, one run per task on
 * each orchestrator's lane, execute's two triggers sharing one, and the consumer
 * of the lane's report of a coding run that failed outside its designed
 * channel.
 */

import { defineFunction, type RegisteredFunction } from "../../temporal/flow/define.js";
import { CODING_RUN_FUNCTIONS, type CodingRunFunction } from "./run-exit.js";

/** The lane scope both execute functions share, so a task runs one pass at a time. */
const EXECUTE_SCOPE = "coding-task-execute";

function isCodingRunFunction(functionId: string): functionId is CodingRunFunction {
  return CODING_RUN_FUNCTIONS.some((id) => id === functionId);
}

export function codingTaskFunctions(): RegisteredFunction[] {
  return [
    defineFunction({
      id: "coding-task-start",
      trigger: "coding/task/start",
      workflowType: "codingPlanWorkflow",
      concurrency: { key: (data) => data.taskId, limit: 1 },
    }),
    defineFunction({
      id: "coding-task-execute",
      trigger: "coding/task/plan-approved",
      workflowType: "codingExecuteWorkflow",
      concurrency: { scope: EXECUTE_SCOPE, key: (data) => data.taskId, limit: 1 },
    }),
    defineFunction({
      id: "coding-task-execute-fix",
      trigger: "coding/task/presubmit-refused",
      workflowType: "codingExecuteWorkflow",
      concurrency: { scope: EXECUTE_SCOPE, key: (data) => data.taskId, limit: 1 },
    }),
    defineFunction({
      id: "coding-task-verify",
      trigger: "coding/task/cli-done",
      workflowType: "codingVerifyWorkflow",
      concurrency: { key: (data) => data.taskId, limit: 1 },
    }),
    defineFunction({
      id: "coding-task-run-failed",
      trigger: "flow/function.failed",
      workflowType: "codingRunFailedWorkflow",
      // Only a coding run's report: no other function's trigger or failure
      // reaches this function's history.
      where: (data) => isCodingRunFunction(data.functionId),
    }),
  ];
}
