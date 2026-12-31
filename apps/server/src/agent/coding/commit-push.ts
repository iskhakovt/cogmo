/**
 * The commits Cogmo makes of what a task left in its worktree, inside the
 * task's containers: the staged commit a verify run checks, and teardown's
 * salvage, committed with no credential in the container and pushed from a
 * second one to the task's WIP ref.
 */

import { err, ok, type Result } from "neverthrow";
import type { SandboxSession } from "../../sandbox/index.js";
import type { GitHubIdentity } from "../../secrets/github.js";
import {
  combine,
  type ExecCapture,
  GIT_IDLE_MS,
  GIT_LOCAL_TOTAL_MS,
  GIT_PUSH_TOTAL_MS,
  HARDENED_CONFIG_FLAGS,
  HARDENED_UPLOAD_PACK,
  runGit,
} from "./container-git.js";

/**
 * Compose a `git commit` author from a `GitHubIdentity`. The email maps
 * to GitHub's noreply alias so commits authored under it reverse-resolve
 * to the bot account on github.com (avatar + "authored by" link), and
 * delivery to the address is blocked by GitHub. Author name is the
 * freeform display label, which we set to the login.
 */
export function commitAuthorFor(identity: GitHubIdentity): { name: string; email: string } {
  return {
    name: identity.login,
    email: `${identity.id}+${identity.login}@users.noreply.github.com`,
  };
}

/** The salvage command that exited non-zero, or the fetched HEAD that moved. */
type WipSalvageStage =
  "status" | "add" | "commit" | "rev-parse" | "rev-list" | "init" | "fetch" | "push";

/** One git command in the worktree, however the caller bounds it; `E` is what stops it. */
type WorktreeGit<E> = (args: ReadonlyArray<string>) => Promise<Result<ExecCapture, E>>;

/** The command that exited non-zero, with its output. */
export interface CommitFailed {
  kind: "failed";
  stage: WipSalvageStage;
  output: string;
}

/** What HEAD names once the worktree holds no uncommitted change. */
export interface CommittedWorktree {
  sha: string;
  treeSha: string;
}

/** The email of every commit Cogmo makes of a worktree. */
export const COGMO_COMMIT_EMAIL = "cogmo-bot@noreply.local";

/** The name and message of a verify run's staging commit, by which the clean-up of ended tasks knows one. */
export function stagingCommit(taskId: string): { authorName: string; message: string } {
  return { authorName: "Cogmo (staged)", message: `staged: ${taskId}` };
}

/** A path staged and then changed again: `add -A` would replace the staged version. */
const STAGED_THEN_CHANGED = /^[MTARC][MTD] /m;
/** A path a merge left unresolved: git commits no index that has one. */
const UNMERGED = /^(?:DD|AU|UD|UA|DU|AA|UU) /m;

/**
 * Commits whatever the worktree holds, unsigned under a fixed author, with
 * `--no-verify` so a hook cannot block it. A version staged and then edited
 * again is committed first, on its own; beside an unresolved merge it can't
 * be, so nothing is committed and the index stays as it is. A clean tree keeps its HEAD; the status asks for untracked files whatever the tree's
 * config says of them. `git` must carry {@link HARDENED_CONFIG_FLAGS}, and its
 * container no credential: the tree's own filters run.
 */
export async function commitWorktree<E>(
  git: WorktreeGit<E>,
  commit: { authorName: string; message: string },
): Promise<Result<CommittedWorktree, CommitFailed | E>> {
  const run = async (
    stage: WipSalvageStage,
    args: ReadonlyArray<string>,
  ): Promise<Result<string, CommitFailed | E>> =>
    (await git(args)).andThen((capture) =>
      capture.exitCode === 0
        ? ok(capture.stdout.trim())
        : err({ kind: "failed" as const, stage, output: combine(capture) }),
    );
  const commitIndex = () =>
    run("commit", [
      "-c",
      "commit.gpgsign=false",
      "-c",
      `user.email=${COGMO_COMMIT_EMAIL}`,
      "-c",
      `user.name=${commit.authorName}`,
      "commit",
      "--no-verify",
      "--allow-empty",
      "-m",
      commit.message,
    ]);
  const status = await run("status", ["status", "--porcelain", "--untracked-files=normal"]);
  if (status.isErr()) return err(status.error);
  if (status.value !== "") {
    if (STAGED_THEN_CHANGED.test(status.value)) {
      if (UNMERGED.test(status.value)) {
        const output = "a staged version edited again, beside an unresolved merge";
        return err({ kind: "failed", stage: "status", output });
      }
      const staged = await commitIndex();
      if (staged.isErr()) return err(staged.error);
    }
    const add = await run("add", ["add", "-A"]);
    if (add.isErr()) return err(add.error);
    const committed = await commitIndex();
    if (committed.isErr()) return err(committed.error);
  }
  const head = await run("rev-parse", ["rev-parse", "HEAD", "HEAD^{tree}"]);
  return head.andThen((shas) => {
    const [sha = "", treeSha = ""] = shas.split("\n");
    return treeSha === ""
      ? err({ kind: "failed" as const, stage: "rev-parse" as const, output: shas })
      : ok({ sha, treeSha });
  });
}

export interface WipCommitParams {
  container: Pick<SandboxSession, "execStreaming">;
  /** Working directory inside the container — typically `/workspace`. */
  worktreeDir: string;
  /** Names the WIP commit. */
  taskId: string;
  /**
   * The tree of the task's last published commit, which HEAD's own commit
   * never is: a tree equal to it has nothing the remote lacks.
   */
  publishedTreeSha: string | null;
}

export type WipCommitResult =
  /** Nothing the remote lacks: HEAD's tree is the published one, or a remote-tracking ref holds HEAD. */
  | { kind: "clean" }
  /** HEAD — the WIP commit, or unpushed commits — has to reach the remote. */
  | { kind: "needs_push"; sha: string }
  | CommitFailed;

/**
 * The salvage's first stage, run with no credential in the container: commit
 * whatever the tree holds as `wip: <taskId>` and report whether HEAD still
 * has to reach the remote. Unsigned under a fixed author, since the user
 * never approved this state, and `--no-verify` so a hook cannot block it.
 * A re-run after a lost result finds the tree clean and unpushed, and
 * reports the same HEAD.
 *
 * Throws when an exec does (the container is gone); the caller owns the
 * container and reads that as the salvage being unavailable.
 */
export async function runWipCommit(params: WipCommitParams): Promise<WipCommitResult> {
  const { container, worktreeDir, taskId } = params;
  const local = (args: ReadonlyArray<string>) =>
    runGit(container, [...HARDENED_CONFIG_FLAGS, ...args], {
      workingDir: worktreeDir,
      env: {},
      timeoutMs: GIT_LOCAL_TOTAL_MS,
      idleTimeoutMs: GIT_IDLE_MS,
    });

  const committed = await commitWorktree<never>(async (args) => ok(await local(args)), {
    authorName: "Cogmo (WIP)",
    message: `wip: ${taskId}`,
  });
  if (committed.isErr()) return committed.error;
  const { sha, treeSha } = committed.value;
  if (treeSha === params.publishedTreeSha) return { kind: "clean" };
  // Commits on HEAD that no remote-tracking ref holds. Zero for a plan that
  // left the tree where the clone put it, so most plan failures and cancels
  // never need the credential container.
  const unpushed = await local(["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  const count = unpushed.stdout.trim();
  if (unpushed.exitCode !== 0 || !/^\d+$/.test(count)) {
    return { kind: "failed", stage: "rev-list", output: combine(unpushed) };
  }
  return count === "0" ? { kind: "clean" } : { kind: "needs_push", sha };
}

export interface WipPushParams {
  container: Pick<SandboxSession, "execStreaming">;
  /** The task tree inside the container — typically `/workspace`. */
  worktreeDir: string;
  /** A path in the container, outside the tree, for the scratch bare repo. */
  scratchGitDir: string;
  /** `coding_repos.remote_url`, pushed to by URL rather than by the tree's `origin`. */
  remoteUrl: string;
  taskId: string;
  /** What {@link runWipCommit} reported; a tree whose HEAD moved since is refused. */
  sha: string;
  /** Env from `provisionAskpass`, given to the push alone. */
  askpassEnv: Readonly<Record<string, string>>;
}

export type WipPushResult =
  | { kind: "pushed"; wipRef: string; sha: string }
  | { kind: "failed"; stage: WipSalvageStage; output: string };

/**
 * The salvage's second stage, the only one with the credential mounted:
 * fetch the tree's HEAD into a fresh bare repo and force-push it from there
 * to `refs/cogmo-wip/<taskId>` on `remoteUrl`. The push reads the scratch
 * repo's config, which the tree does not write, so the tree's remotes,
 * `insteadOf` rewrites, protocol and proxy settings never reach it. The
 * fetch is a local one: the tree's side is `git-upload-pack`, which runs no
 * hooks or filters, with lazy fetch off ({@link HARDENED_UPLOAD_PACK}) and no
 * submodule recursion. A per-task ref makes `--force` safe and the push
 * idempotent.
 *
 * Throws when an exec does (the container is gone), as {@link runWipCommit}.
 */
export async function runWipPush(params: WipPushParams): Promise<WipPushResult> {
  const { container, worktreeDir, scratchGitDir, remoteUrl, taskId, sha, askpassEnv } = params;
  const wipRef = `refs/cogmo-wip/${taskId}`;
  const scratch = (
    args: ReadonlyArray<string>,
    env: Readonly<Record<string, string>>,
    timeoutMs: number,
  ) =>
    runGit(container, [...HARDENED_CONFIG_FLAGS, `--git-dir=${scratchGitDir}`, ...args], {
      workingDir: "/",
      env,
      timeoutMs,
      idleTimeoutMs: GIT_IDLE_MS,
    });

  const init = await scratch(["init", "--bare", "--quiet"], {}, GIT_LOCAL_TOTAL_MS);
  if (init.exitCode !== 0) return { kind: "failed", stage: "init", output: combine(init) };
  const fetch = await scratch(
    [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--update-shallow",
      `--upload-pack=${HARDENED_UPLOAD_PACK}`,
      worktreeDir,
      `+HEAD:${wipRef}`,
    ],
    { GIT_NO_LAZY_FETCH: "1" },
    GIT_PUSH_TOTAL_MS,
  );
  if (fetch.exitCode !== 0) return { kind: "failed", stage: "fetch", output: combine(fetch) };
  const fetched = await scratch(["rev-parse", "--verify", wipRef], {}, GIT_LOCAL_TOTAL_MS);
  if (fetched.exitCode !== 0) {
    return { kind: "failed", stage: "rev-parse", output: combine(fetched) };
  }
  if (fetched.stdout.trim() !== sha) {
    return {
      kind: "failed",
      stage: "fetch",
      output: `HEAD moved after the WIP commit: expected ${sha}, fetched ${fetched.stdout.trim()}`,
    };
  }
  const push = await scratch(
    ["push", "--force", "--no-verify", remoteUrl, `${wipRef}:${wipRef}`],
    askpassEnv,
    GIT_PUSH_TOTAL_MS,
  );
  if (push.exitCode !== 0) return { kind: "failed", stage: "push", output: combine(push) };
  return { kind: "pushed", wipRef, sha };
}
