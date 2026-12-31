/**
 * The row a coding progress renderer starts from (design/coding-delegation.md
 * → Telegram coding progress): read after it subscribes, so a renderer that
 * starts after the plan finalized still shows it.
 */

import type { TaskStoreDeps } from "./coding-run.js";
import type { CodingTaskStatus } from "./store/index.js";
import { describeTaskFailure } from "./task-failure.js";
import { hasCheck } from "./verify-command.js";

export interface CodingProgressSnapshot {
  goal: string;
  status: CodingTaskStatus;
  plan: string | null;
  /** Whether the plan gate cleared: no keyboard is owed. */
  planApproved: boolean;
  /** The failure's line for the user, when the task failed. */
  failure: string | null;
  /** Whether the repo has a check command. */
  checked: boolean;
}

export async function loadCodingProgressSnapshot(
  deps: TaskStoreDeps,
  taskId: string,
): Promise<CodingProgressSnapshot | null> {
  const row = await deps.runInTx(async (tx) => {
    const task = await deps.store.getTask(tx, taskId);
    const repo = task && (await deps.store.getRepoById(tx, task.repoId));
    return repo && { task, repo };
  });
  if (!row) return null;
  const { task, repo } = row;
  return {
    goal: task.goal,
    status: task.status,
    plan: task.plan,
    planApproved: task.planApprovedAt !== null,
    failure:
      task.status === "failed" && task.failureReason !== null
        ? describeTaskFailure({ reason: task.failureReason, detail: task.failureDetail ?? "" })
        : null,
    checked: hasCheck(repo.verifyCommand),
  };
}
