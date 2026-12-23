/**
 * The store handles a coding run's use cases take, and the task/repo load
 * each one opens with.
 */

import type { Transactor } from "../../db/index.js";
import type { CodingRepoRow, CodingStore, CodingTaskRow } from "./store/index.js";

/** The store handles a use case needs to read or write the task row. */
export interface TaskStoreDeps {
  runInTx: Transactor;
  store: CodingStore;
}

/** Reads the task and its repo: cheap point reads. */
export async function loadTaskAndRepo(
  deps: TaskStoreDeps,
  taskId: string,
): Promise<{ task: CodingTaskRow; repo: CodingRepoRow }> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, taskId));
  if (!task) throw new Error(`coding task not found: ${taskId}`);
  const repo = await deps.runInTx((tx) => deps.store.getRepoById(tx, task.repoId));
  if (!repo) throw new Error(`coding repo not found: ${task.repoId}`);
  return { task, repo };
}
