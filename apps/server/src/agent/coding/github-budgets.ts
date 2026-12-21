/**
 * The verify run's GitHub budgets: the start-to-close timeouts of the
 * activities that call GitHub, and one request's deadline within them. Pure,
 * so the workflow sizes its proxies from it and boot hands the request
 * deadline to the activities.
 */

/** `openPullRequest`: the lookup, the create and the adopt after it. */
export const OPEN_PULL_REQUEST_TIMEOUT_MS = 120_000;

/** `recordPrOpened`: the PR's read and one retry. */
export const RECORD_PR_OPENED_TIMEOUT_MS = 60_000;

/** `reconcileTaskPr`: one lookup. */
export const RECONCILE_TASK_PR_TIMEOUT_MS = 60_000;

/** One GitHub request, past which its outcome reads as ambiguous. */
export const GITHUB_REQUEST_TIMEOUT_MS = 25_000;
