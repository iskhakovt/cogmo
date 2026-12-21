/**
 * The coding runs on Temporal (design/coding-delegation.md → Functions and
 * units): the plan orchestrator, one run per task on its own lane, and the
 * consumer of the lane's report of a coding run that failed outside its
 * designed channel.
 */

import { defineFunction, type RegisteredFunction } from "../../temporal/flow/define.js";
import { CODING_RUN_FUNCTIONS, type CodingRunFunction } from "./run-exit.js";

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
      id: "coding-task-run-failed",
      trigger: "flow/function.failed",
      workflowType: "codingRunFailedWorkflow",
      // Only a coding run's report: no other function's trigger or failure
      // reaches this function's history.
      where: (data) => isCodingRunFunction(data.functionId),
    }),
  ];
}
