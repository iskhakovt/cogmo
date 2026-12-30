/**
 * The start-to-close timeouts of the activities that work inside a task's
 * container. Pure, so the workflows size their proxies from it and the create
 * dates the container's expiry past them: the reaper removes an expired
 * container whatever runs in it.
 */

const MINUTE_MS = 60_000;

/** `runPlanSession` and `runExecuteSession`: one CLI session. */
export const CLI_SESSION_TIMEOUT_MS = 35 * MINUTE_MS;

/** `stageTree`: the scratch copy and the repo's install command. */
export const STAGE_TREE_TIMEOUT_MS = 30 * MINUTE_MS;

/** `publishTree`: the commit, the comparison and the push. */
export const PUBLISH_TREE_TIMEOUT_MS = 25 * MINUTE_MS;

/** `runVerify`: the repo's own cap on its suite plus five minutes. */
export function suiteTimeoutMs(verifyTimeoutSeconds: number): number {
  return verifyTimeoutSeconds * 1000 + 5 * MINUTE_MS;
}

/** The most a session waits for a worker once its container is created or found. */
const START_ALLOWANCE_MS = 5 * MINUTE_MS;

/** The life a container needs for an activity of `timeoutMs` still to start in it. */
export function containerLifeMs(timeoutMs: number): number {
  return START_ALLOWANCE_MS + timeoutMs;
}
