/**
 * Git background-maintenance suppression for the task working tree.
 *
 * `git commit` and `git push` each spawn `git maintenance run --auto
 * --detach`, and that detached process goes on writing inside the
 * repository's `.git/` — new packs, `objects/info/packs`, `info/refs` —
 * after the foreground command has already exited. In a task's tree the next
 * step then reads, or renames, a repository still being written. The commits
 * are `stageWorktree`'s and `runWipCommit`'s, in a container, and
 * `allocateWorktree`'s seed commit on the host.
 */

/**
 * Config that switches off git's background maintenance.
 *
 * `maintenance.auto=false` is the one that stops the spawn — measured, not
 * assumed: with only `gc.auto=0` set, `git commit` still spawns
 * `git maintenance run --auto`, because that setting gates the work the
 * spawned process finds to do rather than the spawn. `gc.auto=0` is carried
 * for the older `gc --auto` path.
 */
const NO_BACKGROUND_MAINTENANCE: ReadonlyArray<readonly [key: string, value: string]> = [
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
];

/**
 * The same settings as `git -c` arguments, for a command whose argv we build.
 *
 * `-c` rather than `GIT_CONFIG_COUNT` because the container's ambient
 * environment isn't ours to see. `GIT_CONFIG_COUNT` numbering only composes
 * if you can enumerate every pair already declared, so writing it blind
 * overwrites index 0 of whatever was there. Inside a container that is a
 * live risk rather than a pedantic one: `safe.directory` is exactly the entry
 * that gets added when a bind mount's owner uid doesn't match the exec user,
 * and shadowing it makes git refuse the worktree outright. `-c` sits outside
 * that numbering and composes with whatever config the environment already
 * carries.
 */
export const NO_BACKGROUND_MAINTENANCE_FLAGS: ReadonlyArray<string> =
  NO_BACKGROUND_MAINTENANCE.flatMap(([key, value]) => ["-c", `${key}=${value}`]);
