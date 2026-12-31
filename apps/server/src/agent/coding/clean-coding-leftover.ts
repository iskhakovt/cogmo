/**
 * One ended task's clone (design/coding-delegation.md → Clean-up of ended
 * tasks): deleted when everything in it is on the remote, kept for good when
 * something isn't, and looked at again the next day when that can't be told.
 * The proof and the delete are one use case, so nothing acts on an old proof.
 */

import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { err, ok, type Result } from "neverthrow";
import { logger } from "../../logger.js";
import { cleanupAskpass } from "../../sandbox/askpass.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import type { GitHubIdentity } from "../../secrets/github.js";
import { loggableErrorText } from "../../util/loggable-error.js";
import { worktreePathFor } from "./allocate-task-worktree.js";
import { loadTaskAndRepo } from "./coding-run.js";
import type { GitHubDeps } from "./open-pr.js";
import { type LeftoverProof, proveLeftover } from "./prove-leftover.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";
import {
  inSalvageContainer,
  provisionPatAskpass,
  reapTaskContainers,
  type SalvageSandbox,
} from "./salvage-container.js";
import {
  type CodingRepoRow,
  type CodingTaskRow,
  isTerminalCodingTaskStatus,
} from "./store/index.js";
import type { CodingLeftoverStore, LeftoverVerdict } from "./store/leftovers.js";
import { readTaskPullRequest } from "./task-pull-request.js";
import { taskImage, WORKTREE_DIR_IN_CONTAINER } from "./task-sandbox.js";
import { removeTaskTree } from "./worktree.js";

const log = logger.child({ component: "coding.clean-leftover" });

/** How long a clone outlives its task and its pull request. */
export const LEFTOVER_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/** Cogmo's git directories, inside the container and outside the clone. */
const SCRATCH_DIR = "/tmp/cogmo-leftover";

export interface CleanCodingLeftoverDeps extends RepoIdentityDeps, GitHubDeps {
  leftovers: CodingLeftoverStore;
  sandbox: SalvageSandbox;
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
  worktreesDir: string;
  askpassBaseDir: string;
  /** Test-only: the scratch directory when the "container" is the host. */
  leftoverScratchDir?: string;
}

export type LeftoverOutcome =
  | "removed"
  | "kept"
  /** Its pull request is open, or closed less than the retention ago. */
  | "not_due"
  /** No verdict: the sandbox, GitHub or the remote failed, or the delete did. */
  | "unknown"
  /** Another run settled the row. */
  | "settled";

/** Why a check came to no verdict, for the log. */
interface Unknown {
  why: string;
  detail?: string;
}

const unknown = (why: string, detail?: string) =>
  err({ why, ...(detail !== undefined && { detail }) });

export async function cleanCodingLeftover(
  deps: CleanCodingLeftoverDeps,
  args: { taskId: string; now: Date },
  signal: AbortSignal,
): Promise<LeftoverOutcome> {
  const { taskId, now } = args;
  const started = await deps.runInTx((tx) => deps.leftovers.startCheck(tx, taskId, now));
  if (!started) return "settled";
  const checked = await check(deps, args, signal);
  if (checked.isErr()) {
    log.warn({ taskId, ...checked.error }, "an ended task's clone was not checked");
    return "unknown";
  }
  const verdict = checked.value;
  if (verdict === "not_due") {
    await deps.runInTx((tx) => deps.leftovers.keepWaiting(tx, taskId));
    return verdict;
  }
  const settled = await deps.runInTx((tx) => deps.leftovers.settle(tx, taskId, verdict));
  log.info({ taskId, verdict }, "an ended task's clone is settled");
  return settled ? verdict.status : "settled";
}

async function check(
  deps: CleanCodingLeftoverDeps,
  { taskId, now }: { taskId: string; now: Date },
  signal: AbortSignal,
): Promise<Result<LeftoverVerdict | "not_due", Unknown>> {
  const { task, repo } = await loadTaskAndRepo(deps, taskId);
  const assignment = task.worktreeAssignment;
  if (!isTerminalCodingTaskStatus(task.status) || assignment?.type !== "host-path") {
    throw new Error(`coding task ${taskId} has a leftover row but has not ended with a clone`);
  }
  const identity = await loadRepoIdentity(deps, repo);
  if (identity.isErr()) return unknown("no GitHub identity");
  const pull = await readTaskPullRequest(
    deps,
    identity.value,
    task,
    repo,
    assignment.branch,
    signal,
  );
  if (pull.isErr())
    return unknown("the pull request can't be read", loggableErrorText(pull.error.cause));
  if (pull.value.kind === "open") return ok("not_due");
  if (
    pull.value.kind === "closed" &&
    now.getTime() - pull.value.closedAt.getTime() < LEFTOVER_RETENTION_MS
  ) {
    return ok("not_due");
  }

  const { worktreePath } = assignment;
  if (worktreePath !== worktreePathFor(deps.worktreesDir, repo.name, taskId)) {
    return unknown("the clone is not under the worktrees directory");
  }
  // A disk that isn't mounted has no clones either, so its parent has to be there.
  if (!(await isDirectory(dirname(worktreePath)))) return unknown("no directory for the repo");
  if (await isDirectory(worktreePath)) {
    const proof = await prove(deps, {
      ...{ task, repo, worktreePath, branch: assignment.branch, identity: identity.value },
      prNumber: pull.value.kind === "closed" ? pull.value.number : null,
      signal,
    });
    if (proof.kind === "kept") return ok({ status: "kept", reason: proof.reason });
    if (proof.kind === "unavailable") return unknown("the check failed", proof.detail);
  }
  if (signal.aborted) return unknown("cancelled");
  return (await removeTaskTree(worktreePath))
    ? ok({ status: "removed" })
    : unknown("the clone was not fully deleted");
}

/** The proof, in one container with the clone read-only, once no other of the task's is left. */
async function prove(
  deps: CleanCodingLeftoverDeps,
  args: {
    task: CodingTaskRow;
    repo: CodingRepoRow;
    worktreePath: string;
    branch: string;
    identity: GitHubIdentity;
    prNumber: number | null;
    signal: AbortSignal;
  },
): Promise<LeftoverProof> {
  const { task, repo, identity } = args;
  const image = taskImage(repo, deps.devbaseImage);
  const container = {
    ...{ sandbox: deps.sandbox, taskId: task.id, image },
    resourceLimits: deps.defaultResourceLimits,
    worktree: { hostPath: args.worktreePath, readOnly: true },
  };
  const reaped = await reapTaskContainers(container);
  if (reaped.isErr()) return { kind: "unavailable", detail: reaped.error };
  try {
    await deps.sandbox.ensureImagePresent(image);
    const askpass = provisionPatAskpass(deps.askpassBaseDir, task.id, identity);
    const ran = await inSalvageContainer(container, askpass, (session) =>
      proveLeftover({
        container: session,
        worktreeDir: WORKTREE_DIR_IN_CONTAINER,
        scratchDir: deps.leftoverScratchDir ?? SCRATCH_DIR,
        remoteUrl: repo.remoteUrl,
        taskId: task.id,
        branch: args.branch,
        prNumber: args.prNumber,
        askpassEnv: askpass.env,
        signal: args.signal,
      }),
    );
    return ran.kind === "ran" ? ran.value : { kind: "unavailable", detail: ran.reason };
  } catch (error) {
    return { kind: "unavailable", detail: loggableErrorText(error) };
  } finally {
    cleanupAskpass({ baseDir: deps.askpassBaseDir, rootTaskId: task.id });
  }
}

async function isDirectory(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isDirectory() ?? false;
}
