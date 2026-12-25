/**
 * The verify run's GitHub budgets: the start-to-close timeouts of the
 * activities that call GitHub, and one request's deadline within them. Pure,
 * so the workflow sizes its proxies from it and boot hands the request
 * deadline to the activities.
 */

/** `openPullRequest`: the lookup, the create and the adopt after it. */
export const OPEN_PULL_REQUEST_TIMEOUT_MS = 120_000;

/**
 * `recordPrOpened`: the limit on one attempt and on all of them together, so
 * one that times out is the last. It covers the PR's read and its retries within
 * `READ_RETRY_WINDOW_MS`, whose last request can run one request deadline past
 * it, and leaves a worker restart room for another attempt.
 */
export const RECORD_PR_OPENED_TIMEOUT_MS = 180_000;

/**
 * `getPullRequest`'s retry window: the read and its retries start within it.
 * Longer than one request deadline, so a retry can start after a read hung to it.
 */
export const READ_RETRY_WINDOW_MS = 30_000;

/**
 * `reconcileTaskPr`: the lookup, then for a skill draft's task the PR's read,
 * retried within `READ_RETRY_WINDOW_MS`, and its close.
 */
export const RECONCILE_TASK_PR_TIMEOUT_MS = 120_000;

/** One GitHub request, past which its outcome reads as ambiguous. */
export const GITHUB_REQUEST_TIMEOUT_MS = 25_000;
