/**
 * Commit-and-push runner — slice 4.0f.
 *
 * Runs entirely inside the task container via `container.exec`. The host
 * orchestrator never touches the worktree directly; that keeps the
 * filesystem boundary clean (the container's isolation) and lets the same
 * code work regardless of where the task is executing.
 *
 * Steps:
 *   1. `git status --porcelain` — if empty, skip the commit (idempotent
 *      retry path: a prior run already committed, we just need to push).
 *   2. `git -c gpg.format=ssh -c user.signingkey=<path> -c user.email=...
 *       -c user.name="..." commit -S -m <message>`. Per-invocation `-c`
 *      flags keep the config scoped — no global state in the container.
 *   3. `git push origin <branch>`. PAT auth comes via `GIT_ASKPASS`
 *      (slice 4.0d's per-task helper); `GIT_TERMINAL_PROMPT=0` ensures
 *      missing auth fails fast instead of hanging on a TTY prompt.
 *
 * Every invocation additionally carries
 * `NO_BACKGROUND_MAINTENANCE_FLAGS`: steps 2 and 3 are the two commands
 * that spawn a detached `git maintenance run --auto`, and `worktreeDir` is
 * the host working tree that teardown deletes once the task settles.
 *
 * Discriminates outcomes so the orchestrator can render the right
 * Telegram message and persist the right `failure_reason`. `branch_conflict`
 * is rare (UUIDv7-prefix collision on `cogmo/<idShort>`) but worth its own
 * code so the operator sees a clear message instead of generic git output.
 */

import { err, ok, type Result } from "neverthrow";
import type { SandboxSession } from "../../sandbox/index.js";
import type { GitHubIdentity } from "../../secrets/github.js";
import type { Aborted } from "./aborted.js";
import {
  combine,
  type ExecCapture,
  GIT_IDLE_MS,
  GIT_LOCAL_TOTAL_MS,
  GIT_PUSH_TOTAL_MS,
  type GitExecOptions,
  HARDENED_CONFIG_FLAGS,
  HARDENED_UPLOAD_PACK,
  looksLikeAuthFailure,
  looksLikeBranchConflict,
  runGit,
  runSignalledGit,
} from "./container-git.js";

const REMOTE = "origin";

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

export interface CommitAndPushParams {
  container: Pick<SandboxSession, "execStreaming">;
  /** Working directory inside the container — typically `/workspace`. */
  worktreeDir: string;
  /** Local branch the commit lands on, e.g. `cogmo/<idShort>`. */
  branch: string;
  /** Commit message — typically `task.goal` truncated. */
  commitMessage: string;
  /** In-container path to the SSH signing key (slice 4.0d askpass output). */
  signingKeyPath: string;
  /** Env vars from `provisionAskpass(...)` (`GIT_ASKPASS`, `GIT_TERMINAL_PROMPT`). */
  askpassEnv: Readonly<Record<string, string>>;
  /** Author identity for the commit. */
  author: { name: string; email: string };
  /**
   * Aborting it stops the git command running and starts no further one.
   * Omitted = every command runs to its exit or its exec deadlines.
   */
  signal?: AbortSignal;
}

export type CommitAndPushResult =
  | { kind: "pushed"; commitSha: string; output: string }
  | { kind: "nothing_to_commit"; output: string }
  | { kind: "branch_conflict"; output: string }
  | { kind: "auth_failed"; output: string }
  | { kind: "failed"; output: string }
  /** `signal` aborted: a commit already made stays, and a push may have landed. */
  | Aborted;

export async function runCommitAndPush(params: CommitAndPushParams): Promise<CommitAndPushResult> {
  const { container, worktreeDir, branch, commitMessage, signingKeyPath, askpassEnv, author } =
    params;
  const git = (args: ReadonlyArray<string>, opts: GitExecOptions) =>
    runSignalledGit(container, args, opts, params.signal);
  // 1. Working-tree status. Empty stdout = clean tree.
  const statusRun = await git(["status", "--porcelain"], {
    workingDir: worktreeDir,
    env: askpassEnv,
    timeoutMs: GIT_LOCAL_TOTAL_MS,
    idleTimeoutMs: GIT_IDLE_MS,
  });
  if (statusRun.isErr()) return statusRun.error;
  const status = statusRun.value;
  if (status.exitCode !== 0) {
    return { kind: "failed", output: combine(status) };
  }

  let committed = false;
  if (status.stdout.trim() !== "") {
    // 2. Commit with SSH signing. Stage everything that's tracked or in
    // the worktree — Cogmo doesn't (yet) gate which files Claude
    // modifies, and the verify step that just passed implicitly approved
    // the full diff.
    const addRun = await git(["add", "-A"], {
      workingDir: worktreeDir,
      env: askpassEnv,
      timeoutMs: GIT_LOCAL_TOTAL_MS,
      idleTimeoutMs: GIT_IDLE_MS,
    });
    if (addRun.isErr()) return addRun.error;
    const addResult = addRun.value;
    if (addResult.exitCode !== 0) {
      return { kind: "failed", output: combine(addResult) };
    }

    const commitRun = await git(
      [
        "-c",
        `user.email=${author.email}`,
        "-c",
        `user.name=${author.name}`,
        "-c",
        "gpg.format=ssh",
        "-c",
        `user.signingkey=${signingKeyPath}`,
        "commit",
        "-S",
        "-m",
        commitMessage,
      ],
      {
        workingDir: worktreeDir,
        env: askpassEnv,
        timeoutMs: GIT_LOCAL_TOTAL_MS,
        idleTimeoutMs: GIT_IDLE_MS,
      },
    );
    if (commitRun.isErr()) return commitRun.error;
    const commitResult = commitRun.value;
    if (commitResult.exitCode !== 0) {
      // `git commit` exits 1 when there's nothing to commit — but we
      // already filtered that case via `status --porcelain`. A non-zero
      // here is something else (sign failure, signing-key permission,
      // pre-commit hook from inside the repo).
      return { kind: "failed", output: combine(commitResult) };
    }
    committed = true;
  }

  // 3. Push. Even when nothing was committed locally, push is still safe
  // (a prior run might have committed but failed to push; idempotent
  // retry should converge).
  const pushRun = await git(["push", REMOTE, branch], {
    workingDir: worktreeDir,
    env: askpassEnv,
    timeoutMs: GIT_PUSH_TOTAL_MS,
    idleTimeoutMs: GIT_IDLE_MS,
  });
  if (pushRun.isErr()) return pushRun.error;
  const pushResult = pushRun.value;
  const pushOutput = combine(pushResult);
  if (pushResult.exitCode !== 0) {
    if (looksLikeAuthFailure(pushOutput)) {
      return { kind: "auth_failed", output: pushOutput };
    }
    if (looksLikeBranchConflict(pushOutput)) {
      return { kind: "branch_conflict", output: pushOutput };
    }
    return { kind: "failed", output: pushOutput };
  }

  if (!committed) {
    return { kind: "nothing_to_commit", output: pushOutput };
  }

  // Capture the pushed SHA so the orchestrator (4.0g) can record it on
  // the PR row. `rev-parse HEAD` is cheap; failing here doesn't unwind
  // the push but does mean we record the kind=pushed without a SHA.
  const shaRun = await git(["rev-parse", "HEAD"], {
    workingDir: worktreeDir,
    env: askpassEnv,
    timeoutMs: GIT_LOCAL_TOTAL_MS,
    idleTimeoutMs: GIT_IDLE_MS,
  });
  if (shaRun.isErr()) return shaRun.error;
  const sha = shaRun.value;
  const commitSha = sha.exitCode === 0 ? sha.stdout.trim() : "";
  return { kind: "pushed", commitSha, output: pushOutput };
}

/** The salvage command that exited non-zero, or the fetched HEAD that moved. */
type WipSalvageStage =
  "status" | "add" | "commit" | "rev-parse" | "rev-list" | "init" | "fetch" | "push";

/** One git command in the worktree, however the caller bounds it. */
type WorktreeGit = (args: ReadonlyArray<string>) => Promise<ExecCapture>;

/** What HEAD names once the worktree holds no uncommitted change. */
export interface CommittedWorktree {
  sha: string;
  treeSha: string;
}

/**
 * Commits whatever the worktree holds, unsigned under a fixed author, with
 * `--no-verify` so a hook cannot block it. A clean tree keeps its HEAD. `git`
 * must carry {@link HARDENED_CONFIG_FLAGS}, and its container no credential:
 * the tree's own filters run.
 */
export async function commitWorktree(
  git: WorktreeGit,
  commit: { authorName: string; message: string },
): Promise<Result<CommittedWorktree, { stage: WipSalvageStage; output: string }>> {
  const failed = (stage: WipSalvageStage, run: ExecCapture) => err({ stage, output: combine(run) });
  const status = await git(["status", "--porcelain"]);
  if (status.exitCode !== 0) return failed("status", status);
  if (status.stdout.trim() !== "") {
    const add = await git(["add", "-A"]);
    if (add.exitCode !== 0) return failed("add", add);
    const committed = await git([
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.email=cogmo-bot@noreply.local",
      "-c",
      `user.name=${commit.authorName}`,
      "commit",
      "--no-verify",
      "--allow-empty",
      "-m",
      commit.message,
    ]);
    if (committed.exitCode !== 0) return failed("commit", committed);
  }
  const head = await git(["rev-parse", "HEAD", "HEAD^{tree}"]);
  const [sha = "", treeSha = ""] = head.stdout.trim().split("\n");
  if (head.exitCode !== 0 || treeSha === "") return failed("rev-parse", head);
  return ok({ sha, treeSha });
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
  | { kind: "failed"; stage: WipSalvageStage; output: string };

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

  const committed = await commitWorktree(local, {
    authorName: "Cogmo (WIP)",
    message: `wip: ${taskId}`,
  });
  if (committed.isErr()) return { kind: "failed", ...committed.error };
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
