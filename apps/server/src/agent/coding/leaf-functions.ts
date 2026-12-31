/**
 * The coding leaf functions. On a task's terminal events, each a plain run of
 * one activity, once per task for as long as the namespace retains the closed
 * run. `coding/task/failed` can arrive twice for one task, from the run's
 * failure exit and from reconcile, under different event ids; the task-keyed
 * run id collapses them.
 * `coding-leftovers` is a Schedule, daily: the clean-up of ended tasks' clones.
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
      id: "coding-announce-task-failure",
      trigger: "coding/task/failed",
      workflowType: "announceTaskFailureWorkflow",
      idempotency: (event) => event.data.taskId,
    }),
    defineFunction({
      id: "coding-leftovers",
      workflowType: "codingLeftoversWorkflow",
      cron: { schedule: "41 4 * * *", paused: false },
    }),
  ];
}
