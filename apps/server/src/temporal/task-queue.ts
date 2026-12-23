/**
 * The task queue the worker polls and every workflow starts on. Fixed, not a
 * setting: a workflow stays on the queue it was started on, so under another
 * name the work in progress would wait for a worker that never comes. Each
 * integration file replaces it with its own (`test/integration-setup-per-file.ts`).
 */
export const TASK_QUEUE = "cogmo";
