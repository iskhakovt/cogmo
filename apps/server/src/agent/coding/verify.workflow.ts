/**
 * `coding-task-verify`'s run (design/coding-delegation.md → The workflows):
 * claim the task, then the suite's timeout, credentials → image, the three
 * sessions that stage the tree, run the suite and publish the commit, each
 * created once the one before is gone, the first repeated after a wait while
 * its install cannot reach what it downloads, the last one's release, and the
 * pre-submit, which hands back to a fix pass, fails the task, or proceeds to
 * `pushed`, the PR and its record at `pr_open`. Every `RunExit`, and every
 * failure the catch maps, takes the exit: release the sandbox, tear the
 * worktree down, and past the push attach any open PR to the ended task. The
 * exit runs in a non-cancellable scope. A failure that reaches the top, other
 * than the workflow's own cancellation, reports as `coding_run_failed` with
 * the phase.
 */

import {
  CancellationScope,
  defineQuery,
  log,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  workflowInfo,
} from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import type { SandboxSessionState } from "../../sandbox/index.js";
import type { ActivityOutcome } from "../../temporal/activity.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import type { RunOwner } from "./fail-owned-task.js";
import {
  OPEN_PULL_REQUEST_TIMEOUT_MS,
  RECONCILE_TASK_PR_TIMEOUT_MS,
  RECORD_PR_OPENED_TIMEOUT_MS,
} from "./github-budgets.js";
import type { CodingRunResult, RunExit, VERIFY_PHASES } from "./run-exit.js";
import {
  causeOf,
  type ExitCause,
  endUnlessCancelled,
  exitOf,
  FORWARD,
  HAND_ON_WRITE,
  type RunState,
  releaseTaskSandbox,
  reported,
  settleWorktree,
  type WorktreeFate,
} from "./run-workflow.js";
import {
  PUBLISH_TREE_TIMEOUT_MS,
  STAGE_TREE_TIMEOUT_MS,
  suiteTimeoutMs,
} from "./session-budgets.js";
import type { CodingTaskActivities } from "./task-activities.js";

type VerifyPhase = (typeof VERIFY_PHASES)[number];

/** Where the run is, and the sandbox it holds; `exiting` carries why. */
export type VerifyRunState = RunState<VerifyPhase>;

export const codingVerifyStateQuery = defineQuery<VerifyRunState>("codingRunState");

const { claimCodingTask, readVerifyTimeout, checkTaskCredentials } =
  proxyActivities<CodingTaskActivities>({
    ...FORWARD,
    startToCloseTimeout: "30s",
    retry: { maximumAttempts: 3 },
  });

const { ensureTaskImage } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "30m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

const { createTaskSandbox } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "5m",
  retry: { maximumAttempts: 1 },
});

const { commitAndPush } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "10m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

const { stageTree } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: STAGE_TREE_TIMEOUT_MS,
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

// One attempt: a second commit over the same tree would differ in its time.
const { publishTree } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: PUBLISH_TREE_TIMEOUT_MS,
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

// One attempt: a stalled attempt's removal, by the task's label, would
// otherwise outlive a retry that let the run hand the task on.
const { releaseVerifySandbox } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "2m",
  retry: { maximumAttempts: 1 },
});

// Retried: an attempt finds the verdict an earlier one committed under the
// run and pass and decides from it with no second dry run.
const { runPresubmit } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "6m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 3 },
});

const { handBackForFix, markPushed } = proxyActivities<CodingTaskActivities>(HAND_ON_WRITE);

const { failPresubmit } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 1 },
});

const { openPullRequest } = proxyActivities<CodingTaskActivities>({
  ...FORWARD,
  startToCloseTimeout: OPEN_PULL_REQUEST_TIMEOUT_MS,
  retry: { maximumAttempts: 1 },
});

// It can fail the task, so two attempts must never overlap. With both timeouts
// equal, an attempt that times out has used up the retries' time: only one that
// reported its end is retried.
const { recordPrOpened } = proxyActivities<CodingTaskActivities>({
  ...HAND_ON_WRITE,
  startToCloseTimeout: RECORD_PR_OPENED_TIMEOUT_MS,
  scheduleToCloseTimeout: RECORD_PR_OPENED_TIMEOUT_MS,
});

const { readVerifyHandOff } = proxyActivities<CodingTaskActivities>({
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 3 },
});

const { reconcileTaskPr } = proxyActivities<CodingTaskActivities>({
  startToCloseTimeout: RECONCILE_TASK_PR_TIMEOUT_MS,
  retry: { maximumAttempts: 3 },
});

/** The suite's activity, its timeout the repo's cap plus five minutes. */
function suiteActivity(timeoutSeconds: number): Pick<CodingTaskActivities, "runVerify"> {
  return proxyActivities<CodingTaskActivities>({
    ...FORWARD,
    startToCloseTimeout: suiteTimeoutMs(timeoutSeconds),
    heartbeatTimeout: "1m",
    retry: { maximumAttempts: 1 },
  });
}

/** The verify run's trigger: the execute run's hand-off. */
export type VerifyEvent = FlowEventOf<"coding/task/cli-done">;

/** The run's owner, and the pass its trigger names: 0 for the approved plan's. */
interface VerifyOwner extends RunOwner {
  fixPass: number;
}

/** Where a parked forward path left the task. */
type Parked = "pending_fix" | "pr_open";

/** How the forward path ended: a hand-off, or an owned write's exit. */
type Forward = { kind: "parked"; at: Parked } | { kind: "exit"; exit: RunExit };

/** How the forward path ended, with the phase an exit left from. */
type Ended = { kind: "parked"; at: Parked } | { kind: "exit"; cause: ExitCause; from: VerifyPhase };

/** The phases that run in a session just created. */
type SessionPhase = "staging" | "verifying" | "publishing";

/** The run's progress, as the forward path reports it. */
interface Progress {
  enter(phase: Exclude<VerifyPhase, "exiting" | SessionPhase>): void;
  running(phase: SessionPhase, sandbox: SandboxSessionState): void;
  released(): void;
}

/**
 * How long the run waits before each repeat of an install command whose
 * downloads are out of reach. The next try is the probe; past the last the
 * task fails. A replay reads the list, and a run may already have taken its
 * last wait, so dropping one goes behind `patched()`.
 */
const INSTALL_WAITS_SECONDS: ReadonlyArray<number> = [2 * 60, 15 * 60, 60 * 60, 2 * 60 * 60];

/** The phases from which the task's branch may have an open PR. */
const PAST_THE_PUSH = ["marking_pushed", "opening_pr", "recording_pr"] as const;

export async function codingVerifyWorkflow(event: VerifyEvent): Promise<CodingRunResult> {
  const { workflowId, runId } = workflowInfo();
  const owner: VerifyOwner = {
    taskId: event.data.taskId,
    token: `${workflowId}@${runId}`,
    fixPass: event.data.fixPass ?? 0,
  };
  let state: VerifyRunState = { phase: "claiming", sandbox: null };
  setHandler(codingVerifyStateQuery, () => ({ ...state }));
  const progress: Progress = {
    enter: (phase) => {
      state = { phase, sandbox: state.sandbox };
    },
    running: (phase, sandbox) => {
      state = { phase, sandbox };
    },
    released: () => {
      state = { phase: "releasing", sandbox: null };
    },
  };

  try {
    const claim = await claimCodingTask({
      ...ownerIds(owner),
      claim: "verify",
      fixPass: owner.fixPass,
    });
    return await match(claim)
      .returnType<Promise<CodingRunResult>>()
      .with({ kind: "lost" }, async ({ status }) => {
        log.info("verify claim lost", { taskId: owner.taskId, fixPass: owner.fixPass, status });
        return "skipped";
      })
      .with({ kind: "owned" }, () => run())
      .exhaustive();
  } catch (error) {
    throw reported(error, state.phase);
  }

  /** The forward path, then the exit once when it ended in one. */
  async function run(): Promise<CodingRunResult> {
    const ended = await forwardOrCause();
    return match(ended)
      .returnType<Promise<CodingRunResult>>()
      .with({ kind: "parked" }, async ({ at }) => endUnlessCancelled(at))
      .with({ kind: "exit" }, async ({ cause, from }) => {
        state = { phase: "exiting", sandbox: state.sandbox, cause };
        const result = await CancellationScope.nonCancellable(() => exit(owner, cause, from));
        // A cancel that arrived with a mapped failure, or during the exit.
        return endUnlessCancelled(result);
      })
      .exhaustive();
  }

  /** The forward path's end; the catch covers the forward activities only. */
  async function forwardOrCause(): Promise<Ended> {
    try {
      const forward = await verify(owner, progress);
      return match(forward)
        .returnType<Ended>()
        .with({ kind: "parked" }, (parked) => parked)
        .with({ kind: "exit" }, ({ exit }) => ({
          kind: "exit",
          cause: { kind: "exit", exit },
          from: state.phase,
        }))
        .exhaustive();
    } catch (error) {
      return { kind: "exit", cause: causeOf(error), from: state.phase };
    }
  }
}

function ownerIds(owner: VerifyOwner): RunOwner {
  return { taskId: owner.taskId, token: owner.token };
}

/** The forward path, from the claim to a hand-off or an exit. */
async function verify(owner: VerifyOwner, progress: Progress): Promise<Forward> {
  const exited = (exit: RunExit): Forward => ({ kind: "exit", exit });
  const ids = ownerIds(owner);
  progress.enter("reading_timeout");
  const timeoutSeconds = await readVerifyTimeout({ taskId: owner.taskId });
  progress.enter("checking_credentials");
  const credentials = await checkTaskCredentials({ ...ids, scope: "verify" });
  if (!credentials.ok) return exited(credentials.error);
  progress.enter("pulling_image");
  await ensureTaskImage({ taskId: owner.taskId });
  // Called at the first create: a run open across the deploy that has not
  // reached it takes the three sessions.
  const published = patched("coding-verify-three-sessions")
    ? await verifyInSessions(owner, timeoutSeconds, progress, INSTALL_WAITS_SECONDS)
    : await verifyInOneContainer(ids, timeoutSeconds, progress);
  if (!published.ok) return exited(published.error);
  progress.enter("releasing");
  const released = await releaseVerifySandbox(ids);
  if (!released.ok) return exited(released.error);
  progress.released();
  return match(published.value)
    .returnType<Promise<Forward>>()
    .with({ kind: "hand_back" }, () => handBack(owner, progress))
    .with({ kind: "published" }, ({ branchSha }) => openPr(owner, branchSha, progress))
    .exhaustive();
}

/** The pre-submit on the published tip, then the PR, a hand-back or a failure. */
async function openPr(owner: VerifyOwner, branchSha: string, progress: Progress): Promise<Forward> {
  const exited = (exit: RunExit): Forward => ({ kind: "exit", exit });
  const ids = ownerIds(owner);
  progress.enter("presubmit");
  const decision = await runPresubmit({ ...ids, fixPass: owner.fixPass, branchSha });
  if (!decision.ok) return exited(decision.error);
  return match(decision.value)
    .returnType<Promise<Forward>>()
    .with("fail", async () => {
      progress.enter("failing_presubmit");
      const failed = await failPresubmit(ids);
      return exited(failed.ok ? failed.value : failed.error);
    })
    .with("hand_back", () => handBack(owner, progress))
    .with("proceed", async () => {
      progress.enter("marking_pushed");
      const marked = await markPushedOrFound(owner);
      if (!marked.ok) return exited(marked.error);
      progress.enter("opening_pr");
      const opened = await openPullRequest({ ...ids, branchSha });
      if (!opened.ok) return exited(opened.error);
      progress.enter("recording_pr");
      const { prNumber } = opened.value;
      const recorded = await recordPrOpened({ ...ids, prNumber, branchSha });
      return recorded.ok ? { kind: "parked", at: "pr_open" } : exited(recorded.error);
    })
    .exhaustive();
}

/** The task handed to its next fix pass, after a failed install command or suite, or a refusal. */
async function handBack(owner: VerifyOwner, progress: Progress): Promise<Forward> {
  progress.enter("handing_back");
  const handedBack = await handBackForFix({ ...ownerIds(owner), fixPass: owner.fixPass });
  return handedBack.ok
    ? { kind: "parked", at: "pending_fix" }
    : { kind: "exit", exit: handedBack.error };
}

/** The branch published at a tip the suite passed, or a failed install command or suite to hand back. */
type Published = ActivityOutcome<
  { kind: "published"; branchSha: string } | { kind: "hand_back" },
  RunExit
>;

/**
 * Stage, suite and publish: each create first removes the container before it.
 * `waits` are those left for an install command whose downloads are out of
 * reach: after each, the stage is repeated over the same worktree. No
 * container is held through one, and a Cancel meanwhile is found by the next
 * create's fence.
 */
async function verifyInSessions(
  owner: VerifyOwner,
  timeoutSeconds: number,
  progress: Progress,
  waits: ReadonlyArray<number>,
): Promise<Published> {
  const ids = ownerIds(owner);
  const [retryInSeconds, ...later] = waits;
  progress.enter("creating_sandbox");
  const stage = await createTaskSandbox({ ...ids, phase: "stage" });
  if (!stage.ok) return stage;
  progress.running("staging", stage.value);
  const staged = await stageTree({
    ...ids,
    state: stage.value,
    fixPass: owner.fixPass,
    ...(retryInSeconds !== undefined && { retryInSeconds }),
  });
  if (!staged.ok) return staged;
  return match(staged.value)
    .returnType<Promise<Published>>()
    .with("hand_back", async () => ({ ok: true, value: { kind: "hand_back" } }))
    .with("unavailable", async () => {
      if (retryInSeconds === undefined) {
        throw new Error("stageTree asked for a wait it was not given");
      }
      progress.enter("releasing");
      const released = await releaseVerifySandbox(ids);
      if (!released.ok) return released;
      progress.released();
      progress.enter("awaiting_install");
      await sleep(retryInSeconds * 1000);
      // A deploy during the wait can name another devbase image.
      progress.enter("pulling_image");
      await ensureTaskImage({ taskId: owner.taskId });
      return verifyInSessions(owner, timeoutSeconds, progress, later);
    })
    .with({ sha: P.string }, ({ sha }) => verifyStaged(owner, sha, timeoutSeconds, progress))
    .exhaustive();
}

/** The suite over the staged commit, then its publish. */
async function verifyStaged(
  owner: VerifyOwner,
  stagedSha: string,
  timeoutSeconds: number,
  progress: Progress,
): Promise<Published> {
  const ids = ownerIds(owner);
  progress.enter("creating_sandbox");
  const suite = await createTaskSandbox({ ...ids, phase: "suite" });
  if (!suite.ok) return suite;
  progress.running("verifying", suite.value);
  const { runVerify } = suiteActivity(timeoutSeconds);
  const verified = await runVerify({
    ...ids,
    state: suite.value,
    timeoutSeconds,
    fixPass: owner.fixPass,
  });
  if (!verified.ok) return verified;
  return match(verified.value)
    .returnType<Promise<Published>>()
    .with("hand_back", async () => ({ ok: true, value: { kind: "hand_back" } }))
    .with("passed", () => publishStaged(ids, stagedSha, progress))
    .exhaustive();
}

/** The staged commit pushed from a session of its own. */
async function publishStaged(
  ids: RunOwner,
  stagedSha: string,
  progress: Progress,
): Promise<Published> {
  progress.enter("creating_sandbox");
  const publish = await createTaskSandbox({ ...ids, phase: "publish" });
  if (!publish.ok) return publish;
  progress.running("publishing", publish.value);
  const published = await publishTree({ ...ids, state: publish.value, stagedSha });
  return published.ok
    ? { ok: true, value: { kind: "published", branchSha: published.value.branchSha } }
    : published;
}

/** The order of a run opened before `coding-verify-three-sessions`, kept for its replay. */
async function verifyInOneContainer(
  ids: RunOwner,
  timeoutSeconds: number,
  progress: Progress,
): Promise<Published> {
  progress.enter("creating_sandbox");
  const created = await createTaskSandbox({ ...ids, phase: "verify" });
  if (!created.ok) return created;
  progress.running("verifying", created.value);
  const { runVerify } = suiteActivity(timeoutSeconds);
  const verified = await runVerify({ ...ids, state: created.value, timeoutSeconds });
  if (!verified.ok) return verified;
  progress.enter("pushing");
  const pushed = await commitAndPush({ ...ids, state: created.value });
  return pushed.ok
    ? { ok: true, value: { kind: "published", branchSha: pushed.value.branchSha } }
    : pushed;
}

type MarkPushedOutcome = Awaited<ReturnType<typeof markPushed>>;

/**
 * `markPushed`, or, when its result is lost, its write as one read of the row
 * finds it: `pushed` under the run's token means it landed, and the run goes
 * on to the PR. Any other row takes the catch with the original failure.
 */
async function markPushedOrFound(owner: VerifyOwner): Promise<MarkPushedOutcome> {
  const ids = ownerIds(owner);
  try {
    return await markPushed(ids);
  } catch (error) {
    const lost = match(causeOf(error))
      .with({ kind: P.union("lost", "failed") }, () => true)
      .with({ kind: P.union("exit", "cancelled") }, () => false)
      .exhaustive();
    if (!lost) throw error;
    const found = await readVerifyHandOff({ ...ids, fixPass: owner.fixPass, handOff: "pushed" });
    return match(found)
      .returnType<MarkPushedOutcome>()
      .with("handed_off", () => ({ ok: true, value: "advanced" }))
      .with("ended", "moved", () => {
        throw error;
      })
      .exhaustive();
  }
}

/** The exit (The workflows → `exit`), for a cause the run reached its catch with. */
async function exit(
  owner: VerifyOwner,
  cause: ExitCause,
  from: VerifyPhase,
): Promise<CodingRunResult> {
  const ids = ownerIds(owner);
  const runExit = await exitOf(ids, cause);
  return match({ runExit, from })
    .returnType<Promise<CodingRunResult>>()
    .with(
      { runExit: { kind: "left" }, from: P.union("handing_back", "recording_pr") },
      async ({ from: at }) => {
        // The hand-off may have committed with its result lost. One read of
        // the row says both whether it did and, if not, where the task went:
        // the failure write's earlier read may predate a Cancel.
        const handOff = at === "handing_back" ? "pending_fix" : "pr_open";
        const disposition = await readVerifyHandOff({ ...ids, fixPass: owner.fixPass, handOff });
        return match(disposition)
          .returnType<Promise<CodingRunResult>>()
          .with("handed_off", async () => handOff)
          .with("ended", "moved", (via) => leave(via))
          .exhaustive();
      },
    )
    .with({ runExit: { kind: "left" } }, ({ runExit: left }) => leave(left.via))
    .with({ runExit: { kind: "recorded" } }, () => cleanUp("failed"))
    .exhaustive();

  /** A task another writer moved is its successor's; one that ended is the run's to clean up. */
  function leave(via: "ended" | "moved"): Promise<CodingRunResult> {
    return match(via)
      .returnType<Promise<CodingRunResult>>()
      .with("moved", async () => "skipped")
      .with("ended", () => cleanUp("ended"))
      .exhaustive();
  }

  async function cleanUp(result: "failed" | "ended"): Promise<CodingRunResult> {
    const release = await releaseTaskSandbox(ids);
    // The plan phase allocated the worktree, so every verify exit has one.
    const fate = match(release)
      .returnType<WorktreeFate>()
      .with("unconfirmed", () => ({ kind: "keep", why: "release_unconfirmed" }))
      .with("removed", () => ({ kind: "tear_down" }))
      .exhaustive();
    await settleWorktree(owner.taskId, fate);
    if (PAST_THE_PUSH.some((phase) => phase === from)) {
      const { prNumber } = await reconcileTaskPr({ taskId: owner.taskId });
      if (prNumber !== null)
        log.info("ended task's PR attached", { taskId: owner.taskId, prNumber });
    }
    return result;
  }
}
