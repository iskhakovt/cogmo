import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { logger } from "../../logger.js";
import { describeError } from "../../util/describe-error.js";
import { HARDENED_CONFIG_FLAGS, NO_AMBIENT_ENV, NO_USER_ATTRIBUTES } from "./container-git.js";
import { NO_BACKGROUND_MAINTENANCE_FLAGS } from "./git-maintenance.js";
import type { TaskSeed } from "./types.js";
import { verifyScratchRoot } from "./verify-scratch.js";

const execFileP = promisify(execFile);
const log = logger.child({ component: "coding.worktree" });

export interface AllocateWorktreeParams {
  /** Path to the parent git clone (the `coding_repos.local_path` registry value). */
  repoPath: string;
  /** Branch name to create or check out (e.g. `cogmo/abc123de`). */
  branch: string;
  /** Host filesystem path where the working tree should live. */
  worktreePath: string;
  /**
   * Remote URL (`coding_repos.remote_url`) installed as `origin` on the
   * materialized clone. In-container `git push origin <branch>` and the
   * teardown's WIP salvage both resolve `origin` from the clone's own
   * config, so it must point at the real remote, not at `repoPath`.
   */
  remoteUrl: string;
  /** The assignment's `baseSha` to cut `branch` at; null cuts at the parent's HEAD. */
  baseSha: string | null;
  /** The task's seed: any keeps the host's git config out of the tree, and its `from` is laid over the base. */
  seed: Pick<TaskSeed, "from"> | null;
  /** Kills the clone and checkout in flight. */
  signal?: AbortSignal;
}

export interface AllocateWorktreeResult {
  /** True if we adopted an existing clone on the right branch (crash-recovery happy path). */
  adopted: boolean;
}

/**
 * Materialize the task's working tree as a STANDALONE clone of the parent
 * repo — never a linked `git worktree`. A linked worktree's `.git` is a
 * file pointing at an absolute gitdir inside the parent repo; bind-mounted
 * at `/workspace` in the task container (where the parent repo doesn't
 * exist) every git command dies with "not a git repository". A standalone
 * clone carries its whole `.git` directory inside the tree, so it works at
 * any mount path.
 *
 * Mounting the parent repo's `.git` into the container instead would fix
 * the path but hand the sandboxed task write access to the config and hooks
 * that host-side git (prune, the transport fetches) runs under, so the clone
 * is also the isolation-preserving choice. The clone itself is the sandbox's
 * to write, so the host runs no git in it once it is mounted: the adopt
 * check reads `.git/HEAD` as a file.
 *
 * `--no-hardlinks` keeps the isolation story complete: a default local
 * clone hardlinks object files, sharing inodes with the parent repo, and
 * an in-container write through a shared inode would corrupt the host's
 * objects.
 *
 * Idempotent, so a repeated allocation adopts the clone
 * (design/coding-delegation.md → Worktree teardown, the adopt check). Three cases:
 *
 *   1. A standalone clone already exists at the path with HEAD = `branch`
 *      (see {@link headBranch}) → adopt and return. (A crash between materialization and the
 *      DB update; the clone is already there.)
 *   2. A legacy linked worktree exists at the path (its `.git` is a file)
 *      → remove it and re-materialize as a clone. Linked worktrees never
 *      worked in the container, so there's nothing in one worth keeping.
 *   3. Nothing at the path → fresh clone.
 *
 * Materialization stages into `<path>.partial` and finishes with an atomic
 * rename, so a crash mid-clone never leaves a half-built tree at the final
 * path — retries either adopt a complete clone or start over.
 */
export async function allocateWorktree(
  params: AllocateWorktreeParams,
): Promise<AllocateWorktreeResult> {
  const { repoPath, branch, worktreePath, remoteUrl, baseSha, seed, signal } = params;
  await mkdir(dirname(worktreePath), { recursive: true });

  const existing = await classifyPath(worktreePath);
  if (existing === "clone") {
    const head = await headBranch(worktreePath);
    if (head === branch) {
      log.info({ worktreePath, branch }, "adopting existing clone");
      return { adopted: true };
    }
    throw new Error(
      `worktree path ${worktreePath} exists with branch ${head ?? "<detached>"}, expected ${branch}`,
    );
  }
  if (existing === "linked") {
    // A linked worktree at this path predates the clone-based
    // materialization and is unusable in the container — replace it.
    log.warn({ worktreePath, branch }, "replacing legacy linked worktree with standalone clone");
    await rm(worktreePath, { recursive: true, force: true });
    await pruneWorktreeMetadata(repoPath, worktreePath);
  } else if (existing === "non-git") {
    throw new Error(
      `worktree path ${worktreePath} exists but is not a git working tree — refusing to overwrite`,
    );
  }

  const staging = stagingPathFor(worktreePath);
  await rm(staging, { recursive: true, force: true });
  log.info({ worktreePath, branch }, "materializing standalone clone");
  // A seeded tree is checked out below, by a git that reads no config or
  // attributes of the host's. Its template would make them the clone's own.
  const [clone, checkoutGit] =
    seed === null
      ? [["clone"], git]
      : [[...FROM_PARENT_FLAGS, "clone", "--no-checkout", "--template="], isolatedGit];
  await execFileP("git", [...clone, "--no-hardlinks", repoPath, staging], { signal });
  // `-B` rather than `-b`: the parent repo may carry this branch from a
  // crashed prior attempt (it gets copied into the clone's refs), and the
  // task always starts from its base, or the parent's HEAD tip without one.
  await checkoutGit(
    staging,
    ["checkout", "-B", branch, ...(baseSha === null ? [] : [baseSha])],
    signal,
  );
  if (seed !== null && seed.from !== null) await layOver(staging, repoPath, seed.from, signal);
  await git(staging, ["remote", "set-url", "origin", remoteUrl], signal);
  await rename(staging, worktreePath);
  return { adopted: false };
}

/**
 * A seeded tree's clone and fetch read the host's config, whose
 * `safe.directory` may name the parent repo. They write no files, and run none
 * of its hooks: `core.hooksPath` turns off a directory's, the last flag those
 * config names for the one event the two commands have. Git reads that flag from
 * 2.55. The image's git, 2.47, has no hooks in config; only 2.54 would run them.
 */
const FROM_PARENT_FLAGS: ReadonlyArray<string> = [
  ...HARDENED_CONFIG_FLAGS,
  "-c",
  "hook.reference-transaction.enabled=false",
];

/**
 * Holds the seed commit, so teardown's `rev-list HEAD --not --remotes` reads
 * an untouched seeded tree as clean: an earlier attempt pushed its content. It
 * is outside `origin/`, where a branch of the repo's could take the name.
 */
const SEED_REF = "refs/remotes/cogmo/seed";

/**
 * Makes `from.path` in the staging clone what it is at `from.commitSha`, its
 * deletions included, and commits that on the checked-out branch
 * (design/coding-delegation.md → The seed). A commit without the directory
 * lays nothing over, and a directory that is already the same commits nothing.
 * The commit is never published: `publishTree` takes the tree alone.
 */
async function layOver(
  staging: string,
  repoPath: string,
  from: NonNullable<TaskSeed["from"]>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { commitSha, path } = from;
  await git(
    staging,
    [
      ...FROM_PARENT_FLAGS,
      ...NO_BACKGROUND_MAINTENANCE_FLAGS,
      ...["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", repoPath, commitSha],
    ],
    signal,
  );
  const run = (args: readonly string[]) => isolatedGit(staging, args, signal);
  const entry = await run(["ls-tree", commitSha, "--", path]);
  if (!/^\d+ tree /.test(entry)) return;
  // Removed first: `restore` keeps a file whose blob the base shares, though the
  // seed's own `.gitattributes` may check it out differently.
  await run(["rm", "-r", "--force", "--quiet", "--ignore-unmatch", "--", path]);
  await run(["restore", `--source=${commitSha}`, "--staged", "--worktree", "--", path]);
  if ((await run(["write-tree"])) === (await run(["rev-parse", "HEAD^{tree}"]))) return;
  await run([
    "-c",
    "commit.gpgsign=false",
    "-c",
    "user.email=cogmo-bot@noreply.local",
    "-c",
    "user.name=Cogmo (seed)",
    "commit",
    "--quiet",
    "--no-verify",
    "-m",
    `seed: ${path} at ${commitSha}`,
  ]);
  await run(["update-ref", SEED_REF, "HEAD"]);
}

/**
 * The commit the HEAD of the repo at `repoPath` names: the parent clone the
 * task's tree is cloned from, so the commit a clone of it checks out. Null
 * when HEAD names no commit, an empty repo, which `rev-parse --verify
 * --quiet` reports by exiting 1 with nothing printed. Any other failure (no
 * repo at the path, git missing) rejects.
 */
export async function readHeadSha(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileP("git", [
      "-C",
      repoPath,
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      "HEAD^{commit}",
    ]);
    return stdout.trim();
  } catch (err) {
    if (typeof err === "object" && err !== null && "code" in err && err.code === 1) return null;
    throw err;
  }
}

/**
 * Remove a task working tree (best effort — used in teardown). The clone
 * is fully self-contained, so removal is a plain recursive delete of the
 * tree plus any staging directory a crashed allocation left behind.
 *
 * The parent repo can still hold `worktrees/<name>` metadata from the
 * legacy linked-worktree era; `git worktree prune` clears it so a later
 * `allocateWorktree` at the same path isn't blocked by a stale
 * registration. No-op on repos with no worktree metadata.
 */
export async function removeWorktree(repoPath: string, worktreePath: string): Promise<void> {
  // `force` only swallows ENOENT. A process still writing inside the tree —
  // git's own background maintenance is the usual one, and the salvage's git
  // flags suppress it at the source, but a sandbox process on a bind mount can
  // do it too — makes the walk fail with ENOTEMPTY on whichever directory it was
  // mid-way through. Retries let the delete outlast a writer that is finishing
  // up; without them the tree is left half-removed, and because the failure is
  // logged rather than raised, the next allocation at this path is the first
  // thing that notices.
  const retry = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 } as const;
  await rm(worktreePath, retry).catch((err) => {
    log.warn({ err: describeError(err), worktreePath }, "failed to remove working tree");
  });
  await rm(stagingPathFor(worktreePath), retry).catch((err) => {
    log.warn({ err: describeError(err), worktreePath }, "failed to remove staging dir");
  });
  await pruneWorktreeMetadata(repoPath, worktreePath);
}

function stagingPathFor(worktreePath: string): string {
  return `${worktreePath}.partial`;
}

type PathClass =
  /** Nothing at the path — fresh clone. */
  | "absent"
  /** `.git` is a directory — a standalone clone (adopt or wrong-branch). */
  | "clone"
  /** `.git` is a file (or a symlink) — a legacy linked worktree, unusable in-container. */
  | "linked"
  /** Path exists but holds no `.git` — refuse to overwrite. */
  | "non-git";

/**
 * Classify what (if anything) occupies `worktreePath`. Async `stat` rather
 * than the sync variants so a concurrent allocation doesn't block the event
 * loop. One stat on the path, one `lstat` on its `.git`, which the sandbox
 * may have replaced with a link out of the tree.
 */
async function classifyPath(worktreePath: string): Promise<PathClass> {
  try {
    await stat(worktreePath);
  } catch {
    return "absent";
  }
  try {
    const gitEntry = await lstat(join(worktreePath, ".git"));
    return gitEntry.isDirectory() ? "clone" : "linked";
  } catch {
    return "non-git";
  }
}

async function pruneWorktreeMetadata(repoPath: string, worktreePath: string): Promise<void> {
  await git(repoPath, ["worktree", "prune"]).catch((err) => {
    log.warn({ err: describeError(err), worktreePath }, "git worktree prune failed");
  });
}

/** A symbolic HEAD is one short line; anything longer is not one. */
const MAX_HEAD_BYTES = 1024;

/**
 * The branch a clone's HEAD names, read as a file rather than asked of git:
 * the sandbox writes this tree, config included, and a git process here
 * would run under it. Null for a detached HEAD, and for a HEAD that is not
 * a regular file. `O_NOFOLLOW` refuses a symlink at open, so a link planted
 * in the tree is never followed, and `O_NONBLOCK` keeps a FIFO from
 * blocking the open; the type is then checked on the descriptor itself.
 */
async function headBranch(path: string): Promise<string | null> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(join(path, ".git", "HEAD"), flags).catch(() => null);
  if (handle === null) return null;
  try {
    if (!(await handle.stat()).isFile()) return null;
    // One byte past the cap tells an oversized HEAD from one at the cap.
    const buffer = Buffer.alloc(MAX_HEAD_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_HEAD_BYTES) return null;
    const ref = /^ref: refs\/heads\/(\S+)\s*$/.exec(buffer.toString("utf8", 0, bytesRead));
    return ref?.[1] ?? null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function git(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  const { stdout } = await execFileP("git", ["-C", cwd, ...args], {
    signal,
    env: { ...process.env, ...env },
  });
  return stdout;
}

/**
 * {@link git} under none of the host's config, attributes or hooks. A filter or
 * hook of the host's would make a seeded tree differ from its commits, which
 * teardown would salvage as the session's work.
 */
function isolatedGit(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  return git(
    cwd,
    [
      ...HARDENED_CONFIG_FLAGS,
      ...NO_USER_ATTRIBUTES,
      ...NO_BACKGROUND_MAINTENANCE_FLAGS,
      "--literal-pathspecs",
      ...args,
    ],
    signal,
    // The process's environment can hold git config too.
    { ...NO_AMBIENT_ENV, GIT_CONFIG_COUNT: "0", GIT_CONFIG_PARAMETERS: "" },
  );
}

/** What stands at a path. Only ENOENT is `absent`: any other failure says nothing of it. */
export type PathState = "directory" | "absent" | "other" | "unreadable";

export async function pathState(path: string): Promise<PathState> {
  try {
    return (await lstat(path)).isDirectory() ? "directory" : "other";
  } catch (err) {
    return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT"
      ? "absent"
      : "unreadable";
  }
}

/**
 * Delete an ended task's proven clone and what stands beside it. False when
 * anything is left: the path is no plain directory, or the delete failed part way.
 */
export async function removeTaskTree(worktreePath: string): Promise<boolean> {
  if ((await pathState(worktreePath)) !== "directory") return false;
  // The clone goes last: while it is there, the next check starts from it.
  return (
    (await removeBesideTaskTree(worktreePath)) && (await removeAll(worktreePath, [worktreePath]))
  );
}

/** Delete Cogmo's own copies beside a clone: a dead allocation's staging copy and the verify scratch. */
export function removeBesideTaskTree(worktreePath: string): Promise<boolean> {
  return removeAll(worktreePath, [stagingPathFor(worktreePath), verifyScratchRoot(worktreePath)]);
}

async function removeAll(worktreePath: string, paths: ReadonlyArray<string>): Promise<boolean> {
  for (const path of paths) {
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (err) {
      log.warn({ err: describeError(err), worktreePath }, "failed to remove an ended task's tree");
      return false;
    }
  }
  return true;
}
