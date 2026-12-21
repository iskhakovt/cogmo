/**
 * Verify → push → PR orchestrator (`coding-task-verify`).
 *
 * Triggered by `coding/task/cli-done` after the execute orchestrator flips
 * the task to `pending_verify`. Drives:
 *
 *   pending_verify → verifying → (failed) | (pending_fix) | pushed → pr_open
 *
 *   claim → credentials → verify sandbox → run verify → push branch →
 *   (skills repo) pre-submit → open PR, or hand back to a fix pass
 *
 * The execute run already reaped its container, so this one creates a
 * fresh container with the askpass mount bound, which only this run can
 * `exec` against. On any failure: status=failed, reason persisted, worktree,
 * container and askpass torn down.
 */

import type { Octokit } from "@octokit/rest";
import type { Inngest } from "inngest";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { type EventPublisher, fromStepTools } from "../../inngest/durable.js";
import { buildCodingTaskVerifyCompleteEvent, codingTaskCliDone } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import type { AskpassMaterials } from "../../sandbox/askpass.js";
import type { SandboxClient, SandboxSession, SandboxSessionState } from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import {
  describeResolveIdentityError,
  type GitHubIdentity,
  resolveGitHubIdentity,
} from "../../secrets/github.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { abortedWithoutSignal } from "./aborted.js";
import { AskpassLease } from "./askpass-lease.js";
import type { loadCodingSandboxEnv } from "./auth.js";
import { type CodingRun, codingRun, loadTaskAndRepo } from "./coding-run.js";
import { parseRemoteUrl } from "./open-pr.js";
import { VerifySandboxLease } from "./presubmit-hand-back.js";
import type { PresubmitDeps } from "./presubmit-stage.js";
import type { CodingRepoRow, CodingStore, CodingTaskRow } from "./store/index.js";
import { failTaskFromCatch, recordTaskFailed } from "./task-failure.js";
import {
  CLAIMS,
  claimTask,
  reclaimEndedTask,
  reclaimIfEnded,
  type TaskLeft,
} from "./task-lifecycle.js";
import { lazySession, loadSandboxEnv, taskImage, taskSessionSpec } from "./task-sandbox.js";
import { safeTeardownWorktree } from "./teardown.js";
import type { TaskFailure, WorktreeAssignment } from "./types.js";
import { runVerifyStreaming, type VerifyResult } from "./verify.js";
import { type OpenTaskPrArgs, openTaskPr, pushVerifiedBranch } from "./verify-publish.js";

const log = logger.child({ component: "coding.verify-orchestrator" });

export interface VerifyOrchestratorDeps {
  runInTx: Transactor;
  store: CodingStore;
  /** Records a hand-back's `presubmit-refused` in its transaction. */
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  sandbox: SandboxClient;
  /** Resolves `github_identity:<name>` rows. */
  secretsStore: SecretsStore;
  /** Host root for per-task askpass material. */
  askpassBaseDir: string;
  /** Default base image when the repo has no devcontainer override. */
  devbaseImage: string;
  defaultResourceLimits: ResourceLimits;
  taskTtlMs: number;
  /** The skills repo's pre-submit: register's dry run on the pushed tip. */
  presubmit: PresubmitDeps;
  /**
   * Optional Octokit factory. Tests inject a stub; production omits it
   * and `runOpenPr` constructs a real client from the resolved PAT.
   * Threaded as a factory rather than a pre-built instance because the
   * PAT isn't known until the identity bundle is decrypted per-task.
   */
  octokitFactory?: (pat: string) => Octokit;
  /** Test-only override for the in-sandbox coding-auth resolver. */
  loadCodingSandboxEnv?: typeof loadCodingSandboxEnv;
  /** Test-only — see `TeardownDeps.salvageScratchGitDir`. */
  salvageScratchGitDir?: string;
}

export interface VerifyOrchestratorResult {
  status: "pr_open" | "pushed" | "pending_fix" | "failed" | "skipped";
  failure?: TaskFailure;
  prUrl?: string;
  prNumber?: number;
}

export function createCodingVerifyOrchestrator(
  deps: VerifyOrchestratorDeps,
  inngest: Inngest,
  publisher: EventPublisher,
) {
  return inngest.createFunction(
    {
      id: "coding-task-verify",
      triggers: [codingTaskCliDone],
      retries: 0,
      // Sequentialize per task — guards against duplicate fires from the
      // execute orchestrator's retry path.
      concurrency: { limit: 1, key: "event.data.taskId" },
    },
    async ({ event, step, runId }) => {
      const durable = fromStepTools(step, publisher);
      return runCodingVerify({
        taskId: event.data.taskId,
        fixPass: event.data.fixPass ?? 0,
        runId,
        deps,
        stepRun: durable.run,
        stepSendEvent: durable.sendEvent,
        inngest: publisher,
      });
    },
  );
}

interface RunParams {
  taskId: string;
  /** The skills repo's fix pass that executed, from the trigger; never read from the row. */
  fixPass: number;
  /** See {@link CodingRun.runId}. */
  runId: string;
  deps: VerifyOrchestratorDeps;
  stepRun: CodingRun["stepRun"];
  /** See {@link CodingRun.stepSendEvent}. */
  stepSendEvent: CodingRun["stepSendEvent"];
  inngest: EventPublisher;
}

/** What a run fails with: the task's repo and worktree, for teardown. */
interface VerifyFailureContext {
  repo: CodingRepoRow;
  assignment: WorktreeAssignment;
}

/**
 * Pure orchestration — `stepRun` is Inngest's `step.run` in production
 * and an inline shim in tests.
 */
export async function runCodingVerify(params: RunParams): Promise<VerifyOrchestratorResult> {
  const { taskId, fixPass, deps, inngest } = params;
  const run = codingRun(params, log);
  const { task, repo } = await loadTaskAndRepo(deps, taskId);
  if (!task.worktreeAssignment) {
    throw new Error(`coding task ${taskId} has no worktree_assignment`);
  }
  const assignment = task.worktreeAssignment;

  // Ahead of the credential checks too, since each of them fails the task: a
  // duplicate event tripping, say, a rotated secret would otherwise flip a
  // task another run owns to `failed`. The cost is that a run failing one of
  // them passes through `verifying` for the millisecond the decrypts take —
  // invisible, as both statuses are non-terminal.
  const claim = await claimTask(run, deps, CLAIMS.verify, fixPass);
  if (claim.kind === "lost") {
    run.log.info(
      { transition: claim.transition },
      "verify: status transition lost the race (already verifying or terminal)",
    );
    return { status: "skipped" };
  }

  const failure: VerifyFailureContext = { repo, assignment };
  const credentials = await resolveVerifyCredentials(deps, repo);
  if (credentials.isErr()) return await failVerify(run, deps, failure, credentials.error);
  const { remote, identity, env } = credentials.value;

  const askpassLease = new AskpassLease(deps.askpassBaseDir, taskId);
  const lease = new VerifySandboxLease(deps.sandbox, askpassLease);
  try {
    const askpass = await askpassLease.provision(run, async () => identity);
    const state = await createVerifySandbox(run, deps, { task, repo, assignment, askpass, env });
    const container = lazySession(deps.sandbox, state);

    const verdict = await runVerifyStage(run, inngest, { repo, container, fixPass });
    if (!verdict.ok) return await failVerify(run, deps, failure, verifyFailure(verdict));

    const pushed = await pushVerifiedBranch(run, deps, inngest, {
      task,
      repo,
      branch: assignment.branch,
      identity,
      askpass,
      container,
      fixPass,
      lease,
    });
    if (pushed.isErr()) return await failVerify(run, deps, failure, pushed.error);
    return await match(pushed.value)
      .with({ kind: "left" }, (left) => leaveVerify(run, deps, failure, left, "the push"))
      .with({ kind: "failed" }, (recorded) =>
        teardownFailedVerify(run, deps, failure, recorded.failure),
      )
      .with({ kind: "handed_back" }, (): VerifyOrchestratorResult => ({ status: "pending_fix" }))
      .with({ kind: "pushed" }, ({ branchSha }) =>
        openPr(run, deps, inngest, failure, {
          task,
          repo,
          remote,
          assignment,
          identity,
          branchSha,
          verifyOutput: verdict.output,
        }),
      )
      .exhaustive();
  } catch (err) {
    run.log.error({ err }, "coding verify failed");
    const recorded = await failTaskFromCatch(run, deps, err);
    await safeTeardownWorktree(deps, {
      repo,
      taskId,
      worktreeAssignment: assignment,
    }).catch(() => undefined);
    return match(recorded)
      .with(
        { kind: "recorded" },
        ({ failure }): VerifyOrchestratorResult => ({ status: "failed", failure }),
      )
      .with({ kind: "ended" }, (): VerifyOrchestratorResult => ({ status: "skipped" }))
      .exhaustive();
  } finally {
    // A no-op when no labelled sandbox exists, and skipped after a hand-back
    // reaped both in `teardown-before-fix`.
    await lease.release(run);
  }
}

interface VerifyCredentials {
  remote: { owner: string; repo: string };
  identity: GitHubIdentity;
  env: Readonly<Record<string, string>>;
}

/** A non-zero verdict: the suite failed, or the cap killed it. */
function verifyFailure(verdict: VerifyResult): TaskFailure {
  return {
    reason: verdict.timedOut ? "verify_timed_out" : "verify_failed",
    detail: `exit ${verdict.exitCode}\n\n${verdict.output}`,
  };
}

/**
 * Resolved before any container work, so a repo the wizard hasn't finished
 * fails fast rather than after spinning up a container to throw away — and
 * before askpass is provisioned on disk. Each miss is the task's
 * `credentials_unavailable` failure, with the operator-actionable message as
 * its detail.
 */
async function resolveVerifyCredentials(
  deps: VerifyOrchestratorDeps,
  repo: CodingRepoRow,
): Promise<Result<VerifyCredentials, TaskFailure>> {
  const unavailable = (detail: string): TaskFailure => ({
    reason: "credentials_unavailable",
    detail,
  });
  const remote = parseRemoteUrl(repo.remoteUrl);
  if (!remote) {
    return err(unavailable(`cannot parse owner/repo from remote URL: ${repo.remoteUrl}`));
  }
  const identity = await deps.runInTx((tx) =>
    resolveGitHubIdentity(tx, deps.secretsStore, repo.identityName),
  );
  if (identity.isErr()) return err(unavailable(describeResolveIdentityError(identity.error)));
  const auth = await loadSandboxEnv(deps);
  if (auth.isErr()) return err(unavailable(auth.error.message));
  return ok({ remote, identity: identity.value, env: auth.value });
}

/** The `open-pr` stage; the PR's identity on success. */
async function openPr(
  run: CodingRun,
  deps: VerifyOrchestratorDeps,
  inngest: EventPublisher,
  failure: VerifyFailureContext,
  args: OpenTaskPrArgs,
): Promise<VerifyOrchestratorResult> {
  const pr = await openTaskPr(run, deps, inngest, args);
  if (pr.isErr()) return await failVerify(run, deps, failure, pr.error);
  return await match(pr.value)
    .with({ kind: "left" }, (left) => leaveVerify(run, deps, failure, left, "the PR open"))
    .with(
      { kind: "opened" },
      ({ url, number }): VerifyOrchestratorResult => ({
        status: "pr_open",
        prUrl: url,
        prNumber: number,
      }),
    )
    .exhaustive();
}

/**
 * The task moved out of the status a publishing stage expected. A task that
 * ended (a Cancel) has no owner left, so the run reclaims its worktree and
 * sandbox and leaves the status as the canceller wrote it; one that moved
 * forward belongs to another run, whose resources this one must not touch.
 */
async function leaveVerify(
  run: CodingRun,
  deps: VerifyOrchestratorDeps,
  failure: VerifyFailureContext,
  left: TaskLeft,
  stage: string,
): Promise<VerifyOrchestratorResult> {
  run.log.info(
    { transition: left.transition, via: left.via },
    `verify: task left its status before ${stage} was recorded — stopping`,
  );
  await reclaimIfEnded(run, deps, left, {
    repo: failure.repo,
    assignment: failure.assignment,
    sandbox: { kind: "swept_by_caller" },
    notify: null,
  });
  return { status: "skipped" };
}

/**
 * The failure exit for every failure this run observes: status, event, and
 * worktree teardown. The sandbox and askpass are reaped by the caller's
 * `finally`. A task that already ended under the run is reclaimed instead.
 */
async function failVerify(
  run: CodingRun,
  deps: VerifyOrchestratorDeps,
  failure: VerifyFailureContext,
  taskFailure: TaskFailure,
): Promise<VerifyOrchestratorResult> {
  const recorded = await recordTaskFailed(run, deps, taskFailure, "transition-failed");
  return await match(recorded)
    .with({ kind: "ended" }, async (): Promise<VerifyOrchestratorResult> => {
      await reclaimEndedTask(run, deps, {
        repo: failure.repo,
        assignment: failure.assignment,
        sandbox: { kind: "swept_by_caller" },
        notify: null,
      });
      return { status: "skipped" };
    })
    .with({ kind: "recorded" }, (recordedFailure) =>
      teardownFailedVerify(run, deps, failure, recordedFailure.failure),
    )
    .exhaustive();
}

/**
 * A failure recorded and announced: the worktree goes in `teardown-worktree`,
 * the sandbox and askpass in the caller's `finally`.
 */
async function teardownFailedVerify(
  run: CodingRun,
  deps: VerifyOrchestratorDeps,
  failure: VerifyFailureContext,
  taskFailure: TaskFailure,
): Promise<VerifyOrchestratorResult> {
  await run
    .stepRun("teardown-worktree", () =>
      safeTeardownWorktree(deps, {
        repo: failure.repo,
        taskId: run.taskId,
        worktreeAssignment: failure.assignment,
      }),
    )
    .catch(() => undefined);
  return { status: "failed", failure: taskFailure };
}

/** A fresh container with the askpass dir mounted read-only. */
async function createVerifySandbox(
  run: CodingRun,
  deps: VerifyOrchestratorDeps,
  args: {
    task: CodingTaskRow;
    repo: CodingRepoRow;
    assignment: WorktreeAssignment;
    askpass: AskpassMaterials;
    env: Readonly<Record<string, string>>;
  },
): Promise<SandboxSessionState> {
  const { sandbox } = deps;
  const image = taskImage(args.repo, deps.devbaseImage);
  // Pull the task image if the daemon lacks it, before any container needs it.
  await run.stepRun("ensure-image-present", async () => {
    await sandbox.ensureImagePresent(image);
  });
  const state = await run.stepRun("create-container", async () => {
    const session = await sandbox.create(
      taskSessionSpec({
        sandbox,
        task: args.task,
        assignment: args.assignment,
        askpass: args.askpass,
        image,
        resourceLimits: deps.defaultResourceLimits,
        taskTtlMs: deps.taskTtlMs,
        env: args.env,
      }),
    );
    return session.state;
  });
  return state;
}

/**
 * `run-verify`, then `coding/task/verify-complete`. Durable: the repo's
 * entire suite, and `ok` selects disjoint step sets downstream, so a verdict
 * drifting between replays would plan a step graph the executor never
 * asked for. The runner caps `output` at 8 KiB, keeping the return small.
 */
async function runVerifyStage(
  run: CodingRun,
  inngest: EventPublisher,
  args: { repo: CodingRepoRow; container: () => Promise<SandboxSession>; fixPass: number },
): Promise<VerifyResult> {
  const verdict = await run.stepRun("run-verify", async () => {
    const verified = await runVerifyStreaming({
      container: await args.container(),
      verifyCommand: args.repo.verifyCommand,
      timeoutSeconds: args.repo.verifyTimeoutSeconds,
    });
    return verified.isOk() ? verified.value : abortedWithoutSignal("run-verify");
  });
  await run.stepRun("emit-verify-complete", () =>
    inngest
      .send(
        buildCodingTaskVerifyCompleteEvent(
          {
            taskId: run.taskId,
            ok: verdict.ok,
            exitCode: verdict.exitCode,
            durationMs: verdict.durationMs,
          },
          args.fixPass,
        ),
      )
      .then(() => undefined),
  );
  return verdict;
}
