/**
 * The coding leaf functions, on a task's terminal events: each a plain run of
 * one activity, once per task for as long as the namespace retains the closed
 * run. `coding/task/failed` can arrive twice for one task, from the run's
 * failure exit and from reconcile, under different event ids; the task-keyed
 * run id collapses them. The run-branch cleanup is one function per trigger,
 * so a `failed` doesn't take the run id of a later `pr-opened`.
 */

import { defineFunction, type RegisteredFunction } from "../../temporal/flow/define.js";

export function codingLeafFunctions(): RegisteredFunction[] {
  return [
    defineFunction({
      id: "coding-auto-register-skill",
      trigger: "coding/task/pr-opened",
      workflowType: "autoRegisterSkillWorkflow",
      idempotency: (event) => event.data.taskId,
    }),
    defineFunction({
      id: "coding-cleanup-run-branch",
      trigger: "coding/task/pr-opened",
      workflowType: "cleanupRunBranchWorkflow",
      idempotency: (event) => event.data.taskId,
    }),
    defineFunction({
      id: "coding-keep-run-branch",
      trigger: "coding/task/failed",
      workflowType: "cleanupRunBranchWorkflow",
      idempotency: (event) => event.data.taskId,
    }),
    defineFunction({
      id: "coding-announce-task-failure",
      trigger: "coding/task/failed",
      workflowType: "announceTaskFailureWorkflow",
      idempotency: (event) => event.data.taskId,
    }),
  ];
}
