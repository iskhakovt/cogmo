/**
 * Fetches the commit a skill draft's task published into the local skills
 * repo (design/coding-delegation.md → Draft tasks → The attempt's commit).
 */

import { err, ok, type Result, ResultAsync } from "neverthrow";
import { logger } from "../../logger.js";
import { type GitEnv, runGit, withGitAskpass } from "../../secrets/git-askpass.js";
import { revParse } from "../../skills/git-ops.js";
import { describeError } from "../../util/describe-error.js";
import { loadTaskAndRepo } from "./coding-run.js";
import { looksLikeAuthFailure } from "./container-git.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";

const log = logger.child({ component: "coding.fetch-task-tip" });

/** The fetch's cap: one task's commits take seconds. */
const FETCH_TIMEOUT_MS = 60_000;

/**
 * Gives git the PAT for `origin` alone, so a redirect or a URL rewrite to
 * another origin, HTTP included, goes without it. The host's own credential
 * helpers and askpass neither answer nor store it.
 */
function patFor(origin: string, askpass: GitEnv): { flags: string[]; env: Record<string, string> } {
  const helper = '!echo username=x-access-token; echo "password=$("$COGMO_PAT_HELPER")"; :';
  return {
    flags: ["-c", "credential.helper=", "-c", `credential.${origin}.helper=${helper}`],
    env: { GIT_ASKPASS: "", COGMO_PAT_HELPER: askpass.GIT_ASKPASS },
  };
}

/** `unreachable` includes a commit the remote no longer has. git's message is logged only. */
export type FetchTipError =
  { kind: "credentials_unavailable" } | { kind: "auth_failed" } | { kind: "unreachable" };

export interface FetchTaskTipDeps extends RepoIdentityDeps {
  /** The bare skills repo the commit is kept in. */
  skillsRepoPath: string;
}

/** The ref that keeps a draft task's published commit in the skills repo. */
export function draftTipRef(taskId: string): string {
  return `refs/cogmo-draft/${taskId}`;
}

/**
 * The task's `published_commit`, by sha, under `refs/cogmo-draft/<taskId>`:
 * outside `refs/heads/`, where no `cogmo skills register --branch` can name
 * it. A ref that already names the commit is returned without the remote. An
 * aborted call throws `signal`'s reason.
 */
export async function fetchTaskTip(
  deps: FetchTaskTipDeps,
  args: { taskId: string },
  signal: AbortSignal,
): Promise<Result<string, FetchTipError>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  // A draft asks only for a task that published.
  if (task.publishedCommit === null) throw new Error(`coding task ${task.id} published nothing`);
  const sha = task.publishedCommit.commitSha;
  const ref = draftTipRef(task.id);
  const held = await revParse(deps.skillsRepoPath, ref);
  signal.throwIfAborted();
  if (held.isOk() && held.value === sha) return ok(sha);
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
  const fetchTip = (pat?: ReturnType<typeof patFor>) =>
    runGit(
      [
        ...(pat?.flags ?? []),
        "-C",
        deps.skillsRepoPath,
        "fetch",
        "--no-tags",
        "--",
        repo.remoteUrl,
        `+${sha}:${ref}`,
      ],
      undefined,
      { signal: bounded, detached: true, env: { GIT_TERMINAL_PROMPT: "0", ...pat?.env } },
    );
  // Only HTTPS takes the PAT: SSH has its own keys, and HTTP would send it in clear.
  let fetching: () => Promise<unknown> = fetchTip;
  const remote = URL.parse(repo.remoteUrl);
  if (remote?.protocol === "https:") {
    const identity = await loadRepoIdentity(deps, repo);
    signal.throwIfAborted();
    if (identity.isErr()) return err({ kind: "credentials_unavailable" });
    fetching = () =>
      withGitAskpass(identity.value.pat, (askpass) => fetchTip(patFor(remote.origin, askpass)));
  }
  const fetched = await ResultAsync.fromPromise(fetching(), (error: unknown) => error);
  signal.throwIfAborted();
  if (fetched.isOk()) {
    // git exits 0 when it refuses the ref, as for a commit of a shallow remote.
    const kept = await revParse(deps.skillsRepoPath, ref);
    signal.throwIfAborted();
    if (kept.isOk() && kept.value === sha) return ok(sha);
    log.warn({ taskId: task.id, sha }, "task's commit fetched but not kept");
    return err({ kind: "unreachable" });
  }
  log.warn({ err: fetched.error, taskId: task.id, sha }, "task's commit not fetched");
  return err({
    kind: looksLikeAuthFailure(describeError(fetched.error)) ? "auth_failed" : "unreachable",
  });
}
