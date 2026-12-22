/**
 * The verify run's GitHub budgets: the start-to-close timeouts of the
 * activities that call GitHub, and one request's deadline within them. Pure,
 * so the workflow sizes its proxies from it and boot hands the request
 * deadline to the activities.
 */

/** `openPullRequest`: the lookup, the create and the adopt after it. */
export const OPEN_PULL_REQUEST_TIMEOUT_MS = 120_000;

/** `recordPrOpened`: its attempt's own deadline, and the margin past it. */
export const RECORD_PR_OPENED_TIMEOUT_MS = 75_000;

/**
 * Past this an attempt of `recordPrOpened` starts no write. It covers the PR's
 * read and its retries within `READ_RETRY_WINDOW_MS`, whose last request can
 * run one request deadline past it. It ends before the activity's timeout, of
 * which the attempt learns only after the next one may have started.
 */
export const RECORD_PR_OPENED_DEADLINE_MS = 60_000;

/**
 * `getPullRequest`'s retry window: the read and its retries start within it.
 * Longer than one request deadline, so a retry can start after a read hung to it.
 */
export const READ_RETRY_WINDOW_MS = 30_000;

/** `reconcileTaskPr`: one lookup. */
export const RECONCILE_TASK_PR_TIMEOUT_MS = 60_000;

/** One GitHub request, past which its outcome reads as ambiguous. */
export const GITHUB_REQUEST_TIMEOUT_MS = 25_000;
