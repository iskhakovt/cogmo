/**
 * The `runPresubmit` activity, the skills repo's pre-submit: register's dry
 * run on the task's pushed tip (design/coding-delegation.md → Skills-repo
 * pre-submit), under the task watch. The verdict is written to the row under
 * the run's token, and only its decision leaves the activity: a refusal with
 * a fix pass left is handed back, any other refusal and a stale base fail
 * the task (`failPresubmit` rebuilds the failure from the row), and every
 * other verdict proceeds to the PR.
 */

import { createHash } from "node:crypto";
import { err, ok, type Result, ResultAsync } from "neverthrow";
import { isMatching, match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import { runGit, withGitAskpass } from "../../secrets/git-askpass.js";
import type { GitHubIdentity } from "../../secrets/github.js";
import { cutDryRunText, type RegisterPause } from "../../skills/deploy/register-result.js";
import { deleteRef, revParse } from "../../skills/git-ops.js";
import { SKILLS_CODING_REPO_NAME } from "../../skills/repo.js";
import type { RegisterDryRun, SkillRunner } from "../../skills/runner.js";
import type { SkillDraftStore } from "../../skills/store/drafts.js";
import type { SkillManifest } from "../../skills/types.js";
import { abortable } from "../../util/abortable.js";
import { describeError } from "../../util/describe-error.js";
import { redactSecretsInText } from "../../util/redact-secrets.js";
import { ABORTED, type Aborted, rejectedBy } from "./aborted.js";
import { REGISTER_TIMEOUT_MS } from "./auto-register-skill.js";
import { loadTaskAndRepo } from "./coding-run.js";
import { exitOfLeft, failedExit, type OwnedWriteDeps, type RunOwner } from "./fail-owned-task.js";
import { fitFindings } from "./presubmit-findings.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";
import type { RunExit } from "./run-exit.js";
import { type CodingRepoRow, type CodingTaskRow, leftRow } from "./store/index.js";
import { watchedWork } from "./task-watch.js";
import {
  PRESUBMIT_FIX_PASSES,
  type PresubmitUnavailableCause,
  type PresubmitVerdict,
  type TaskFailure,
} from "./types.js";
import { OUTPUT_CAP_BYTES } from "./verify.js";

const log = logger.child({ component: "coding.presubmit-stage" });

export interface PresubmitDeps {
  /** Register's dry run. */
  skillRunner: Pick<SkillRunner, "checkRegister">;
  /** A draft's spec, which its task's commit is held to. */
  draftStore: Pick<SkillDraftStore, "getDraft">;
  /** The bare skills repo register reads, which the branch is fetched into. */
  skillsRepoPath: string;
  /** The server's release, recorded on each verdict. */
  releaseVersion: string;
}

export interface PresubmitStageDeps extends OwnedWriteDeps, RepoIdentityDeps {
  presubmit: PresubmitDeps;
}

export interface RunPresubmitArgs extends RunOwner {
  /** The run's pass, from its trigger: the verdict's key with the token. */
  fixPass: number;
  /** The tip `publishTree` published, which the PR names. */
  branchSha: string;
}

/** Where the run goes from the pre-submit. */
export type PresubmitDecision = "proceed" | "fail" | "hand_back";

/** Why this stage, rather than a register check, judged nothing. */
type StageCause = Exclude<PresubmitUnavailableCause, RegisterPause>;

/** What the dry run judged, or why nothing was judged: a verdict before its key. */
type Judged =
  RegisterDryRun | { kind: "unavailable"; sha: string | null; cause: StageCause; detail: string };

/** A verdict this stage reaches without the dry run, its detail cut as the dry run's are. */
function stageUnavailable(sha: string | null, cause: StageCause, detail: string): Judged {
  return { kind: "unavailable", sha, cause, detail: cutDryRunText(detail) };
}

/**
 * The pre-submit, on the skills repo only; any other repo proceeds. A verdict
 * keyed to this run and pass is returned with no second dry run, and a
 * refusal an earlier pass stored for the same tip and release with nothing
 * written: the same tip under the same release gets the same verdict.
 * Otherwise the tip is judged under the watch and the verdict written under
 * the run's token, first write for the run and pass winning, so two
 * overlapping attempts both return the decision of the verdict that landed.
 * `attempt` is the activity's attempt number, which with the run and pass
 * keeps each attempt's scratch ref its own.
 */
export async function runPresubmit(
  deps: PresubmitStageDeps,
  args: RunPresubmitArgs,
  bounds: { cancellation: AbortSignal; intervalMs: number },
  attempt: number,
): Promise<Result<PresubmitDecision, RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  if (repo.name !== SKILLS_CODING_REPO_NAME) return ok("proceed");
  const assignment = task.worktreeAssignment;
  if (assignment === null) throw new Error(`coding task ${args.taskId} has no worktree`);
  const key = { runId: args.token, fixPass: args.fixPass };
  const stored = task.presubmitVerdict;
  if (stored !== null && stored.runId === key.runId && stored.fixPass === key.fixPass) {
    return ok(decisionOf(stored, key));
  }
  const repeated = {
    kind: "refused",
    fixPass: P.number.lt(args.fixPass),
    sha: args.branchSha,
    releaseVersion: deps.presubmit.releaseVersion,
  } as const;
  if (isMatching(repeated, stored)) return ok(decisionOf(stored, key));

  const approved = await approvedManifest(deps, task);
  const identity = await loadRepoIdentity(deps, repo);
  if (identity.isErr()) return failedExit(deps, args, identity.error);
  const watched = await watchedWork(
    deps,
    { ...args, live: ["verifying"] },
    bounds,
    async (signal) => {
      const judged = await judgeTip(deps.presubmit, {
        taskId: args.taskId,
        ref: scratchRef(args, attempt),
        repo,
        branch: assignment.branch,
        branchSha: args.branchSha,
        identity: identity.value,
        approved,
        signal,
      });
      // `watchedWork` returns the watch's exit or throws Temporal's
      // cancellation for any abort; an abort with neither is a bug.
      if (judged.isErr()) throw new Error("presubmit aborted with no abort signalled");
      return judged.value;
    },
  );
  if (watched.isErr()) return err(watched.error);
  const verdict: PresubmitVerdict = {
    ...watched.value,
    runId: key.runId,
    fixPass: key.fixPass,
    checkedAt: new Date().toISOString(),
    releaseVersion: deps.presubmit.releaseVersion,
  };
  const written = await deps.runInTx((tx) =>
    deps.store.setTaskPresubmitVerdict(tx, args.taskId, verdict),
  );
  return match(written)
    .returnType<Result<PresubmitDecision, RunExit>>()
    .with({ kind: "recorded" }, () => {
      log.info({ taskId: args.taskId, verdict: verdict.kind }, "register dry run judged the tip");
      return ok(decisionOf(verdict, key));
    })
    .with({ kind: "kept" }, ({ verdict: held }) => {
      log.info(
        { taskId: args.taskId, verdict: held.kind, dropped: verdict.kind },
        "an earlier attempt's verdict stands",
      );
      return ok(decisionOf(held, key));
    })
    .with({ kind: "left" }, ({ status }) => err(exitOfLeft(leftRow(status))))
    .exhaustive();
}

/**
 * Each verdict's transition (design/coding-delegation.md → Skills-repo
 * pre-submit → State machine). A refusal keyed to another run or pass is a
 * repeated one, and fails the task, as does one with no pass left.
 * `unavailable` judged nothing, and register runs the same checks again with
 * its own pausing outcome. `base_moved` proceeds too: the draft's register
 * ends the draft on it.
 */
function decisionOf(
  verdict: PresubmitVerdict,
  key: { runId: string; fixPass: number },
): PresubmitDecision {
  return match(verdict)
    .returnType<PresubmitDecision>()
    .with({ kind: P.union("passed", "unavailable", "base_moved") }, () => "proceed")
    .with({ kind: "refused" }, (refused) => {
      const own = refused.runId === key.runId && refused.fixPass === key.fixPass;
      return own && key.fixPass < PRESUBMIT_FIX_PASSES ? "hand_back" : "fail";
    })
    .with({ kind: "stale_base" }, () => "fail")
    .exhaustive();
}

/**
 * The failure a failing verdict stands for, as `failPresubmit` records it.
 * Any other verdict, or none, is an invariant violation: `fail` is decided
 * only on a refusal or a stale base.
 */
export function presubmitFailure(verdict: PresubmitVerdict | null): TaskFailure {
  return match(verdict)
    .returnType<TaskFailure>()
    .with({ kind: "refused" }, ({ findings }) => ({
      reason: "presubmit_refused",
      detail: refusedDetail(findings),
    }))
    .with({ kind: "stale_base" }, ({ sha, mainSha }) => ({
      reason: "presubmit_stale_base",
      detail: `main is at ${mainSha}, and the pushed tip ${sha} does not contain it. Merge main into the branch and register it by hand.`,
    }))
    .with(null, { kind: P.union("passed", "unavailable", "base_moved") }, (held) => {
      throw new Error(`a failing pre-submit decided on ${held?.kind ?? "no verdict"}`);
    })
    .exhaustive();
}

/**
 * The findings as `failure_detail` carries them: at
 * most 8 KiB once masked, as verify output is, cut at a finding boundary.
 */
function refusedDetail(findings: readonly string[]): string {
  return fitFindings(
    findings,
    (text) => Buffer.byteLength(redactSecretsInText(text)) <= OUTPUT_CAP_BYTES,
  );
}

interface JudgeArgs {
  taskId: string;
  repo: CodingRepoRow;
  branch: string;
  branchSha: string;
  identity: GitHubIdentity;
  approved: SkillManifest | null;
  /** The attempt's own scratch ref, `scratchRef`. */
  ref: string;
  /** Aborting it stops the fetch and the dry run as their deadline does; nothing is judged. */
  signal: AbortSignal;
}

/** The manifest a skill draft's task is held to; null for any other task. */
async function approvedManifest(
  deps: PresubmitStageDeps,
  { id, triggerSource, triggerRef }: CodingTaskRow,
): Promise<SkillManifest | null> {
  if (triggerSource !== "skill_draft") return null;
  const draft =
    triggerRef === null
      ? undefined
      : await deps.runInTx((tx) => deps.presubmit.draftStore.getDraft(tx, triggerRef));
  if (draft === undefined) throw new Error(`coding task ${id} has no skill draft`);
  return draft.spec.manifest;
}

/**
 * One attempt's scratch ref, flat under `refs/cogmo-presubmit/`:
 * `<task-id>-<run>-<fixPass>-<attempt>`, where `<run>` is the first 16 hex
 * digits of the run token's SHA-256, since the token's `:` is not allowed in a
 * ref name. Attempts of one run, and of runs of other passes, never share a
 * ref, and none nests beneath another ref of the directory.
 */
export function scratchRef(owner: RunPresubmitArgs, attempt: number): string {
  const run = createHash("sha256").update(owner.token).digest("hex").slice(0, 16);
  return `refs/cogmo-presubmit/${owner.taskId}-${run}-${owner.fixPass}-${attempt}`;
}

/**
 * Fetches the pushed branch from the remote into the bare repo, as the
 * auto-register does, under the attempt's scratch ref, and dry-runs register
 * on the fetched tip within the auto-register's deadline. The ref
 * sits outside `refs/heads/`, so no `cogmo skills register --branch` can name
 * it, and goes once the stage has its verdict. A failed fetch, a tip other
 * than the pushed one and the deadline judge nothing; a fetch or dry run the
 * caller's abort stopped judges nothing either, while one that failed or met
 * its deadline first keeps that verdict. Any other throw is a bug.
 */
async function judgeTip(deps: PresubmitDeps, args: JudgeArgs): Promise<Result<Judged, Aborted>> {
  const { ref } = args;
  const deadline = AbortSignal.timeout(REGISTER_TIMEOUT_MS);
  const signal = AbortSignal.any([deadline, args.signal]);
  try {
    const fetched = await ResultAsync.fromPromise(
      withGitAskpass(args.identity.pat, (env) =>
        runGit(
          ["-C", deps.skillsRepoPath, "fetch", args.repo.remoteUrl, `+${args.branch}:${ref}`],
          env,
          { signal },
        ),
      ),
      (e: unknown) => e,
    );
    if (fetched.isErr()) {
      if (rejectedBy(args.signal, fetched.error)) return err(ABORTED);
      const cause = deadline.aborted ? "deadline" : "fetch_failed";
      return ok(stageUnavailable(null, cause, describeError(fetched.error)));
    }
    const resolved = await revParse(deps.skillsRepoPath, ref);
    if (resolved.isErr()) throw new Error(`presubmit: ${ref} is missing after its fetch`);
    const sha = resolved.value;
    if (sha !== args.branchSha) {
      return ok(
        stageUnavailable(
          sha,
          "branch_moved",
          `${args.branch} is at ${sha} on the remote, not at the pushed ${args.branchSha}`,
        ),
      );
    }
    return await dryRunWithin(deps, {
      taskId: args.taskId,
      sha,
      approved: args.approved,
      signal,
      caller: args.signal,
    });
  } finally {
    await deleteRef(deps.skillsRepoPath, ref).catch((err: unknown) => {
      log.warn(
        { err, taskId: args.taskId, ref },
        "presubmit: scratch ref not deleted; outside refs/heads/ it is inert",
      );
    });
  }
}

/**
 * The dry run, raced against the deadline: a sandbox create or delete takes
 * no signal, so the dry run can outlast it. Past the deadline it is left to
 * finish on its own, each check deleting the session it opened once its
 * create returns, and whatever it settles to is dropped, since only this
 * stage writes the verdict; a late failure other than the deadline's own
 * abort is logged. `signal` carries the deadline and the `caller`'s signal;
 * a dry run the caller's abort stopped is `aborted`, not judged.
 */
async function dryRunWithin(
  deps: PresubmitDeps,
  opts: {
    taskId: string;
    sha: string;
    approved: SkillManifest | null;
    signal: AbortSignal;
    caller: AbortSignal;
  },
): Promise<Result<Judged, Aborted>> {
  const { sha, approved, signal, caller } = opts;
  const dryRun = deps.skillRunner.checkRegister({ sha, approved, signal });
  return abortable(dryRun, signal).then(
    (judged) => ok<Judged, Aborted>(judged),
    (e: unknown) => {
      if (!signal.aborted) throw e;
      // The caller's abort alone, after the dry run failed on its own: the
      // failure stands, and no deadline passed to judge it by.
      if (caller.aborted && signal.reason === caller.reason && !rejectedBy(caller, e)) {
        throw e;
      }
      dryRun.catch((late: unknown) => {
        // A check that honours the signal rejects with its reason: that is the
        // deadline doing its job, not a failure.
        if (late === signal.reason) return;
        log.warn(
          { err: late, taskId: opts.taskId },
          "presubmit: the dry run left at its deadline failed",
        );
      });
      if (rejectedBy(caller, e)) return err<Judged, Aborted>(ABORTED);
      return ok<Judged, Aborted>(stageUnavailable(sha, "deadline", describeError(e)));
    },
  );
}
