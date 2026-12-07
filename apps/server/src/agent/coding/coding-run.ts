/**
 * One orchestrator run over one coding task: the handles every stage
 * takes, and the task/repo load each run opens with.
 */

import type { Logger } from "pino";
import type { Transactor } from "../../db/index.js";
import type { Durable, EventPublisher } from "../../inngest/durable.js";
import type { CodingRepoRow, CodingStore, CodingTaskRow } from "./store/index.js";

export interface CodingRun {
  taskId: string;
  /**
   * Inngest run id, stamped on the ownership claim so a re-executed claim can
   * tell its own committed write from a duplicate delivery's. Tests pass any
   * stable string.
   */
  runId: string;
  stepRun: Durable["run"];
  /**
   * Durable emit, through the publisher inside a step
   * ({@link publishInStep}). The failure channel uses it so a transient send
   * blip surfaces as a function failure (caught by the
   * `coding-task-reconcile` system-event subscriber) rather than a
   * silently-swallowed `coding/task/failed` event.
   */
  stepSendEvent: Durable["sendEvent"];
  log: Logger;
}

/**
 * A run's `stepSendEvent`: `publisher.send` inside the step `id`, so an event
 * a Temporal function concerns reaches the dispatcher as well as Inngest.
 */
export function publishInStep(
  stepRun: Durable["run"],
  publisher: EventPublisher,
): Durable["sendEvent"] {
  return (id, events) => stepRun(id, () => publisher.send(events).then(() => undefined));
}

/** A run from an orchestrator's params, logging under its component logger. */
export function codingRun(
  params: Pick<CodingRun, "taskId" | "runId" | "stepRun" | "stepSendEvent">,
  componentLog: Logger,
): CodingRun {
  const { taskId, runId, stepRun, stepSendEvent } = params;
  return { taskId, runId, stepRun, stepSendEvent, log: componentLog.child({ taskId, runId }) };
}

/** The store handles a stage needs to read or write the task row. */
export interface TaskStoreDeps {
  runInTx: Transactor;
  store: CodingStore;
}

/** Reads the task and its repo. Outside any step: cheap point reads, re-run on every invocation. */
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
