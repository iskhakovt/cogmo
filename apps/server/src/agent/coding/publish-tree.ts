/**
 * The verify run's publish session (design/coding-delegation.md → Tests
 * without credentials): the staged tree signed as one commit on the task's
 * last published one and pushed. The session holds the PAT and the signing
 * key, so nothing from the worktree runs here: git runs in a scratch
 * repository of Cogmo's, and the worktree's config reaches only the hardened
 * `git-upload-pack` that serves the fetch.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { askpassMaterialsFor } from "../../sandbox/askpass.js";
import type { SandboxClient, SandboxSession, SandboxSessionState } from "../../sandbox/index.js";
import type { Aborted } from "./aborted.js";
import { loadTaskAndRepo } from "./coding-run.js";
import { commitAuthorFor } from "./commit-push.js";
import {
  combine,
  type ExecCapture,
  GIT_IDLE_MS,
  GIT_LOCAL_TOTAL_MS,
  GIT_PUSH_TOTAL_MS,
  HARDENED_CONFIG_FLAGS,
  HARDENED_UPLOAD_PACK,
  looksLikeAuthFailure,
  looksLikeBranchConflict,
  runSignalledGit,
} from "./container-git.js";
import { failedExit, type OwnedWriteDeps, ownedWrite, type RunOwner } from "./fail-owned-task.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";
import type { RunExit } from "./run-exit.js";
import type { CodingTaskRow } from "./store/index.js";
import { CONTAINER_NOT_LIVE, liveRunContainer, WORKTREE_DIR_IN_CONTAINER } from "./task-sandbox.js";
import { watchedWork } from "./task-watch.js";
import type { PublishedCommit, TaskFailure } from "./types.js";

/** The scratch repository, inside the publish container and outside the worktree. */
const SCRATCH_GIT_DIR = "/tmp/cogmo-publish.git";

const STAGED_REF = "refs/cogmo/staged";
const PARENT_REF = "refs/cogmo/parent";

/** What the published commit descends from. */
export type PublishParent =
  /** A commit an earlier verify of the task pushed. */
  | { kind: "published"; sha: string }
  /** The commit the task's branch was cut from. */
  | { kind: "base"; sha: string }
  /** No base on the assignment: an empty repo, or an assignment older than the field. */
  | { kind: "unrecorded" };

/**
 * A refused verdict names the tip an earlier pass pushed, which is what a task
 * first pushed by a release without `published_commit` has to go by.
 */
export function publishParent(
  task: Pick<CodingTaskRow, "publishedCommit" | "presubmitVerdict" | "worktreeAssignment">,
): PublishParent {
  if (task.publishedCommit !== null) {
    return { kind: "published", sha: task.publishedCommit.commitSha };
  }
  if (task.presubmitVerdict?.kind === "refused") {
    return { kind: "published", sha: task.presubmitVerdict.sha };
  }
  const base = task.worktreeAssignment?.baseSha;
  return base === undefined ? { kind: "unrecorded" } : { kind: "base", sha: base };
}

export interface PublishStagedParams {
  container: Pick<SandboxSession, "execStreaming">;
  /** The read-only worktree inside the container, `/workspace`. */
  worktreeDir: string;
  scratchGitDir: string;
  /** `coding_repos.remote_url`, by URL rather than by the worktree's `origin`. */
  remoteUrl: string;
  branch: string;
  /** The commit the suite's checkout was made from; a worktree whose HEAD moved is refused. */
  stagedSha: string;
  parent: PublishParent;
  message: string;
  author: { name: string; email: string };
  signingKeyPath: string;
  /** Given to the commands that reach the remote alone. */
  askpassEnv: Readonly<Record<string, string>>;
  signal: AbortSignal;
}

export type PublishStagedResult =
  | ({ kind: "pushed" } & PublishedCommit)
  | { kind: "branch_conflict"; output: string }
  | { kind: "auth_failed"; output: string }
  | { kind: "failed"; output: string }
  | Aborted;

type Failed = Extract<PublishStagedResult, { output: string }>;

/** Signs the staged tree onto its parent and pushes it, without force. */
export async function publishStaged(params: PublishStagedParams): Promise<PublishStagedResult> {
  const { stagedSha, remoteUrl, worktreeDir } = params;
  const scratch = (
    args: ReadonlyArray<string>,
    opts: {
      env?: Readonly<Record<string, string>>;
      timeoutMs?: number;
      idleTimeoutMs?: number;
    } = {},
  ) =>
    runSignalledGit(
      params.container,
      [...HARDENED_CONFIG_FLAGS, `--git-dir=${params.scratchGitDir}`, ...args],
      {
        workingDir: "/",
        env: opts.env ?? {},
        timeoutMs: opts.timeoutMs ?? GIT_LOCAL_TOTAL_MS,
        idleTimeoutMs: opts.idleTimeoutMs ?? GIT_IDLE_MS,
      },
      params.signal,
    );
  const remote = { env: params.askpassEnv, timeoutMs: GIT_PUSH_TOTAL_MS };
  /** The command's trimmed stdout, or its failure read by `failure`. */
  const must = async (
    run: Promise<Result<ExecCapture, Aborted>>,
    failure?: (output: string) => Failed,
  ): Promise<Result<string, Failed | Aborted>> =>
    (await run).andThen((capture) => {
      if (capture.exitCode === 0) return ok(capture.stdout.trim());
      const output = combine(capture);
      return err(failure === undefined ? { kind: "failed" as const, output } : failure(output));
    });
  const fetchFromWorktree = (refspec: string) =>
    scratch(
      [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        // Without it a shallow worktree's refs are refused, at exit 0.
        "--update-shallow",
        `--upload-pack=${HARDENED_UPLOAD_PACK}`,
        worktreeDir,
        refspec,
      ],
      // A local fetch prints nothing until it ends, so only the total caps it.
      {
        env: { GIT_NO_LAZY_FETCH: "1" },
        timeoutMs: GIT_PUSH_TOTAL_MS,
        idleTimeoutMs: GIT_PUSH_TOTAL_MS,
      },
    );
  const remoteFailure = (output: string): Failed =>
    looksLikeAuthFailure(output) ? { kind: "auth_failed", output } : { kind: "failed", output };

  const init = await must(scratch(["init", "--bare", "--quiet"]));
  if (init.isErr()) return init.error;
  const fetched = await must(fetchFromWorktree(`+HEAD:${STAGED_REF}`));
  if (fetched.isErr()) return fetched.error;
  const staged = await must(scratch(["rev-parse", STAGED_REF, `${STAGED_REF}^{tree}`]));
  if (staged.isErr()) return staged.error;
  const [head = "", treeSha = ""] = staged.value.split("\n");
  if (head !== stagedSha) {
    return {
      kind: "failed",
      output: `HEAD moved after the tree was staged: expected ${stagedSha}, fetched ${head}`,
    };
  }

  const parentFetched = await match(params.parent)
    .returnType<Promise<Result<string | null, Failed | Aborted>>>()
    .with({ kind: "published" }, async ({ sha }) =>
      (
        await must(
          scratch(
            ["fetch", "--no-tags", "--no-write-fetch-head", remoteUrl, `+${sha}:${PARENT_REF}`],
            remote,
          ),
          remoteFailure,
        )
      ).map(() => sha),
    )
    .with({ kind: "base" }, async ({ sha }) =>
      (await must(fetchFromWorktree(`+${sha}:${PARENT_REF}`))).map(() => sha),
    )
    .with({ kind: "unrecorded" }, async () => {
      const heads = await must(scratch(["ls-remote", "--heads", remoteUrl], remote), remoteFailure);
      return heads.andThen((listed) =>
        listed === ""
          ? ok(null)
          : err({
              kind: "failed" as const,
              output: "the task records no base commit, and its repository is not empty",
            }),
      );
    })
    .exhaustive();
  if (parentFetched.isErr()) return parentFetched.error;
  const parent = parentFetched.value;

  const commit = await commitOnto(parent);
  if (commit.isErr()) return commit.error;
  const commitSha = commit.value;
  const pushed = await must(
    scratch(["push", "--no-verify", remoteUrl, `${commitSha}:refs/heads/${params.branch}`], remote),
    (output) =>
      looksLikeBranchConflict(output) && !looksLikeAuthFailure(output)
        ? { kind: "branch_conflict", output }
        : remoteFailure(output),
  );
  if (pushed.isErr()) return pushed.error;
  return { kind: "pushed", commitSha, treeSha };

  /** The parent itself when the tree is its own, so an unchanged tip keeps its sha. */
  async function commitOnto(on: string | null): Promise<Result<string, Failed | Aborted>> {
    if (on !== null) {
      const parentTree = await must(scratch(["rev-parse", `${on}^{tree}`]));
      if (parentTree.isErr()) return err(parentTree.error);
      if (parentTree.value === treeSha) return ok(on);
    }
    return must(
      scratch([
        "-c",
        `user.email=${params.author.email}`,
        "-c",
        `user.name=${params.author.name}`,
        "-c",
        "gpg.format=ssh",
        "-c",
        `user.signingkey=${params.signingKeyPath}`,
        "commit-tree",
        "-S",
        ...(on === null ? [] : ["-p", on]),
        "-m",
        params.message,
        treeSha,
      ]),
    );
  }
}

export interface PublishTreeDeps extends OwnedWriteDeps, RepoIdentityDeps {
  sandbox: Pick<SandboxClient, "tryResumeByTaskId">;
  /** Host root of the per-task askpass dirs, mounted in the publish session. */
  askpassBaseDir: string;
  /** Test-only: the scratch repository's path when the "container" is the host. */
  publishScratchGitDir?: string;
}

export interface PublishTreeArgs extends RunOwner {
  /** The publish session the run created. */
  state: SandboxSessionState;
  stagedSha: string;
}

/**
 * The `publishTree` activity: the published commit, written to the row under
 * the run's token once the push landed. The PAT reaches git through the
 * mounted askpass dir, never as an argument.
 */
export async function publishTree(
  deps: PublishTreeDeps,
  args: PublishTreeArgs,
  bounds: { cancellation: AbortSignal; intervalMs: number },
): Promise<Result<{ branchSha: string }, RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const assignment = task.worktreeAssignment;
  // The plan run allocated it; the claim's pass reached verify through it.
  if (assignment === null) throw new Error(`coding task ${args.taskId} has no worktree`);
  const identity = await loadRepoIdentity(deps, repo);
  if (identity.isErr()) return failedExit(deps, args, identity.error);
  const askpass = askpassMaterialsFor(deps.askpassBaseDir, args.taskId);
  const watched = await watchedWork(
    deps,
    { ...args, live: ["verifying"] },
    bounds,
    async (signal): Promise<PublishStagedResult | { kind: "not_live" }> => {
      const container = await liveRunContainer(deps.sandbox, args.taskId, args.state);
      if (container === null) return { kind: "not_live" };
      return publishStaged({
        container,
        worktreeDir: WORKTREE_DIR_IN_CONTAINER,
        scratchGitDir: deps.publishScratchGitDir ?? SCRATCH_GIT_DIR,
        remoteUrl: repo.remoteUrl,
        branch: assignment.branch,
        stagedSha: args.stagedSha,
        parent: publishParent(task),
        message: task.goal,
        author: commitAuthorFor(identity.value),
        signingKeyPath: askpass.signingKeyPath,
        askpassEnv: askpass.env,
        signal,
      });
    },
  );
  if (watched.isErr()) return err(watched.error);
  const failed = (reason: TaskFailure["reason"], detail: string) =>
    failedExit(deps, args, { reason, detail });
  return match(watched.value)
    .returnType<Promise<Result<{ branchSha: string }, RunExit>>>()
    .with({ kind: "pushed" }, async ({ commitSha, treeSha }) => {
      const written = await deps.runInTx((tx) =>
        deps.store.setOwnedTaskFields(tx, args.taskId, args.token, {
          publishedCommit: { commitSha, treeSha },
        }),
      );
      return ownedWrite(written).map(() => ({ branchSha: commitSha }));
    })
    .with({ kind: "branch_conflict" }, ({ output }) => failed("branch_conflict", output))
    .with({ kind: "auth_failed" }, ({ output }) => failed("auth_failed", output))
    .with({ kind: "failed" }, ({ output }) => failed("push_failed", output))
    .with({ kind: "not_live" }, () => failedExit(deps, args, CONTAINER_NOT_LIVE))
    .with({ kind: "aborted" }, () => {
      // As in `stageTree`: `watchedWork` settles every abort itself.
      throw new Error("publishing aborted with no abort signalled");
    })
    .exhaustive();
}
