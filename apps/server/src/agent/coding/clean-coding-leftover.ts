/**
 * One ended task's clone (design/coding-delegation.md → Clean-up of ended
 * tasks): deleted when everything in it is on the remote, kept for good when
 * something isn't, and looked at again the next day when that can't be told.
 * The proof and the delete are one use case, so nothing acts on an old proof.
 */

import { dirname } from "node:path";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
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
import type { LeftoverFailure } from "./types.js";
import { pathState, removeBesideTaskTree, removeTaskTree } from "./worktree.js";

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
  /** There was no clone. */
  | "gone"
  | "kept"
  /** Its pull request is open, or closed less than the retention ago. */
  | "not_due"
  /** No verdict: the sandbox, GitHub or the remote failed, or the delete did. */
  | "unknown"
  /** Another run settled the row. */
  | "settled";

/** Why a check came to no verdict. The detail is for the log. */
interface Unknown {
  reason: LeftoverFailure;
  detail?: string;
}

type Checked = Result<LeftoverVerdict | "not_due", Unknown>;

const unknown = (reason: LeftoverFailure, detail?: string): Checked =>
  err({ reason, ...(detail !== undefined && { detail }) });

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
    const { reason } = checked.error;
    log.warn({ taskId, ...checked.error }, "an ended task's clone was not checked");
    return (await deps.runInTx((tx) => deps.leftovers.recordFailure(tx, taskId, reason)))
      ? "unknown"
      : "settled";
  }
  const verdict = checked.value;
  if (verdict === "not_due") {
    return (await deps.runInTx((tx) => deps.leftovers.keepWaiting(tx, taskId)))
      ? "not_due"
      : "settled";
  }
  const settled = await deps.runInTx((tx) => deps.leftovers.settle(tx, taskId, verdict));
  log.info({ taskId, verdict }, "an ended task's clone is settled");
  return settled ? verdict.status : "settled";
}

async function check(
  deps: CleanCodingLeftoverDeps,
  { taskId, now }: { taskId: string; now: Date },
  signal: AbortSignal,
): Promise<Checked> {
  const { task, repo } = await loadTaskAndRepo(deps, taskId);
  const assignment = task.worktreeAssignment;
  if (!isTerminalCodingTaskStatus(task.status) || assignment?.type !== "host-path") {
    throw new Error(`coding task ${taskId} has a leftover row but has not ended with a clone`);
  }
  const identity = await loadRepoIdentity(deps, repo);
  if (identity.isErr()) return unknown("no_identity");
  const { branch, worktreePath } = assignment;
  const pull = await readTaskPullRequest(deps, identity.value, task, repo, branch, signal);
  if (pull.isErr()) {
    return unknown("pull_request_unreadable", loggableErrorText(pull.error.cause));
  }
  const checkClone = (prNumber: number | null) =>
    settleClone(deps, {
      task,
      repo,
      worktreePath,
      branch,
      identity: identity.value,
      prNumber,
      signal,
    });
  return match(pull.value)
    .returnType<Checked | Promise<Checked>>()
    .with({ kind: "open" }, () => ok("not_due"))
    .with({ kind: "none" }, () => checkClone(null))
    .with({ kind: "closed" }, ({ number, closedAt }) =>
      now.getTime() - closedAt.getTime() < LEFTOVER_RETENTION_MS
        ? ok("not_due")
        : checkClone(number),
    )
    .exhaustive();
}

interface CloneArgs {
  task: CodingTaskRow;
  repo: CodingRepoRow;
  worktreePath: string;
  branch: string;
  identity: GitHubIdentity;
  prNumber: number | null;
  signal: AbortSignal;
}

/** Proves the due clone and deletes it, once none of the task's containers can write to it. */
async function settleClone(deps: CleanCodingLeftoverDeps, args: CloneArgs): Promise<Checked> {
  const { task, repo, worktreePath, signal } = args;
  if (worktreePath !== worktreePathFor(deps.worktreesDir, repo.name, task.id)) {
    return unknown("path", "the clone is not under the worktrees directory");
  }
  // A disk that isn't mounted has no clones either, so its parent has to be there.
  if ((await pathState(dirname(worktreePath))) !== "directory") {
    return unknown("path", "no directory for the repo");
  }
  const reaped = await reapTaskContainers({ sandbox: deps.sandbox, taskId: task.id });
  if (reaped.isErr()) return unknown("check_failed", reaped.error);
  return match(await pathState(worktreePath))
    .returnType<Promise<Checked>>()
    .with("directory", async () =>
      match(await prove(deps, args))
        .returnType<Checked | Promise<Checked>>()
        .with({ kind: "kept" }, ({ reason }) => ok({ status: "kept", reason }))
        .with({ kind: "unavailable" }, ({ detail }) => unknown("check_failed", detail))
        .with({ kind: "proven" }, async () => {
          if (signal.aborted) return unknown("interrupted");
          return (await removeTaskTree(worktreePath))
            ? ok({ status: "removed" })
            : unknown("delete_failed");
        })
        .exhaustive(),
    )
    .with("absent", async () =>
      (await removeBesideTaskTree(worktreePath))
        ? ok({ status: "gone" })
        : unknown("delete_failed"),
    )
    .with("other", "unreadable", async (state) => unknown("path", `the clone's path is ${state}`))
    .exhaustive();
}

/** The proof, in one container with the clone read-only. */
async function prove(deps: CleanCodingLeftoverDeps, args: CloneArgs): Promise<LeftoverProof> {
  const { task, repo, identity } = args;
  const image = taskImage(repo, deps.devbaseImage);
  const container = {
    ...{ sandbox: deps.sandbox, taskId: task.id, image },
    resourceLimits: deps.defaultResourceLimits,
    worktree: { hostPath: args.worktreePath, readOnly: true },
  };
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
