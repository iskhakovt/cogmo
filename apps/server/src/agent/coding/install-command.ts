/**
 * The exit code by which a repo's `verify_install_command` says no change to
 * the branch can make it pass (`EX_CONFIG`): the task fails with no fix pass.
 */
export const INSTALL_CANNOT_PASS = 78;

/**
 * The exit code by which it says what it fetches could not be reached and a
 * later run may pass (`EX_TEMPFAIL`): the run keeps the worktree and repeats
 * it, and no fix pass is spent.
 */
export const INSTALL_UNAVAILABLE = 75;
