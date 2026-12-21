/**
 * The execute orchestrator (`coding-task-execute`): a sequence of named
 * stages over one coding task. The stages live in their own modules, and
 * this file owns the order, the early exits and the failure channel around
 * them.
 *
 *   execute: claim → execute sandbox → execute session → hand off to
 *            verify; on the skills repo also a fix pass, claimed on a
 *            pre-submit refusal
 */

import type { Inngest } from "inngest";
import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { type EventPublisher, fromStepTools } from "../../inngest/durable.js";
import { codingTaskPlanApproved, codingTaskPresubmitRefused } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import type { SandboxClient } from "../../sandbox/index.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { loadCodingSandboxEnv } from "./auth.js";
import type { BackendUsage, CodingBackend } from "./backend.js";
import { type CodingRun, codingRun, loadTaskAndRepo } from "./coding-run.js";
import {
  checkExecutable,
  type ExecuteTrigger,
  endExecuteFailed,
  handOffToVerify,
} from "./execute-outcomes.js";
import { acquireExecuteSandbox } from "./execute-sandbox.js";
import {
  type ExecuteSession,
  fixPassOf,
  persistSessionUsage,
  runExecuteSession,
} from "./execute-session.js";
import { type ExecuteStreamHandle, NULL_EXECUTE_STREAM } from "./progress-stream.js";
import type { CodingRepoRow, CodingStore } from "./store/index.js";
import {
  describeRecordedFailure,
  failTaskFromCatch,
  type RecordedFailure,
} from "./task-failure.js";
import { CLAIMS, claimTask } from "./task-lifecycle.js";
import { lazySession } from "./task-sandbox.js";
import { safeTeardownWorktree } from "./teardown.js";
import type { TaskFailure, WorktreeAssignment } from "./types.js";

const log = logger.child({ component: "coding.orchestrator" });

export interface CodingOrchestratorDeps {
  runInTx: Transactor;
  store: CodingStore;
  sandbox: SandboxClient;
  backend: CodingBackend;
  /**
   * Resolves the Claude Code subscription token for the sandbox env, and
   * the `github_identity:<name>` row behind the failure-cascade WIP push.
   */
  secretsStore: SecretsStore;
  /** Default base image when the repo has no devcontainer override. */
  devbaseImage: string;
  /** Per-task resource caps. P2 reads these from `coding_repos` overrides. */
  defaultResourceLimits: ResourceLimits;
  /** Idle TTL for the task container — the reaper picks up after this expires. */
  taskTtlMs: number;
  /** Host root for per-task git worktrees — `${worktreesDir}/<repo>/<id-short>`. */
  worktreesDir: string;
  /** Host root for per-task askpass material, which a failure's WIP push provisions. */
  askpassBaseDir: string;
  /** The task's execute progress. Bootstrap passes the registry's; defaults to `NULL_EXECUTE_STREAM`. */
  openExecuteStream?: (taskId: string) => Promise<ExecuteStreamHandle>;
  /**
   * Test-only override for the in-sandbox coding-auth resolver. Threaded
   * from `BootstrapOptions.codingAuthOverride`; production leaves it
   * undefined so missing `claude_code_oauth_token` still fails fast.
   */
  loadCodingSandboxEnv?: typeof loadCodingSandboxEnv;
}

export interface CodingExecuteResult {
  status: "pending_verify" | "failed" | "skipped";
  failure?: TaskFailure;
}

/**
 * Consumes `coding/task/plan-approved` and runs `claude -p --resume <sid>
 * --permission-mode bypassPermissions` in the task container (recreating it
 * if the reaper got it first). Sandbox isolation is the security boundary;
 * the CLI resolves every tool call locally. `retries: 0`: file edits inside
 * the container are not idempotent under retry.
 *
 * Also consumes `coding/task/presubmit-refused`, a skills-repo fix pass: a
 * fresh session in a fresh sandbox, with no plan gate.
 */
export function createCodingExecuteOrchestrator(
  deps: CodingOrchestratorDeps,
  inngest: Inngest,
  publisher: EventPublisher,
) {
  return inngest.createFunction(
    {
      id: "coding-task-execute",
      triggers: [codingTaskPlanApproved, codingTaskPresubmitRefused],
      retries: 0,
      concurrency: { limit: 1, key: "event.data.taskId" },
    },
    async ({ event, step, runId }) => {
      const durable = fromStepTools(step, publisher);
      // Matched on the payload, not the name: the SDK's event union also
      // carries `inngest/function.invoked`, whose data is either payload.
      const trigger = match(event.data)
        .returnType<ExecuteTrigger>()
        .with({ fixPass: P.number }, ({ fixPass }) => ({ kind: "fix", fixPass }))
        .with({ approvedAt: P.string }, () => ({ kind: "approved" }))
        .exhaustive();
      return runCodingExecute({
        taskId: event.data.taskId,
        trigger,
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
  /** See {@link CodingRun.runId}. */
  runId: string;
  deps: CodingOrchestratorDeps;
  stepRun: CodingRun["stepRun"];
  /** See {@link CodingRun.stepSendEvent}. */
  stepSendEvent: CodingRun["stepSendEvent"];
}

interface ExecuteRunParams extends RunParams {
  /** Emits `coding/task/cli-done`, the hand-off to the verify orchestrator. */
  inngest: EventPublisher;
  /** The run's trigger; a fix pass's pass is read from it, never from the row. */
  trigger: ExecuteTrigger;
}

/** How an execute failure exit reads to the run's caller. */
function executeResultOf(recorded: RecordedFailure): CodingExecuteResult {
  return match(recorded)
    .with(
      { kind: "recorded" },
      ({ failure }): CodingExecuteResult => ({ status: "failed", failure }),
    )
    .with({ kind: "ended" }, (): CodingExecuteResult => ({ status: "skipped" }))
    .exhaustive();
}

/** The session completed: record its usage and hand off to verify. */
async function publishExecute(
  run: CodingRun,
  deps: CodingOrchestratorDeps,
  inngest: EventPublisher,
  args: {
    exit: { repo: CodingRepoRow; assignment: WorktreeAssignment; stream: ExecuteStreamHandle };
    usage: BackendUsage | undefined;
    session: ExecuteSession;
  },
): Promise<CodingExecuteResult> {
  const { exit, usage, session } = args;
  await persistSessionUsage(run, deps, usage, session);
  const handOff = await handOffToVerify(run, deps, inngest, {
    ...exit,
    usage,
    fixPass: fixPassOf(session),
  });
  return match(handOff)
    .with("handed_off", (): CodingExecuteResult => ({ status: "pending_verify" }))
    .with("left_executing", (): CodingExecuteResult => ({ status: "skipped" }))
    .exhaustive();
}

/**
 * The execute orchestration. `stepRun` is Inngest's `step.run` in production
 * and an inline shim in tests, so this runs without booting Inngest.
 */
export async function runCodingExecute(params: ExecuteRunParams): Promise<CodingExecuteResult> {
  const { deps, trigger } = params;
  const run = codingRun(params, log);
  const { task, repo } = await loadTaskAndRepo(deps, run.taskId);

  const claim = await match(trigger)
    .with({ kind: "approved" }, () => claimTask(run, deps, CLAIMS.execute))
    .with({ kind: "fix" }, ({ fixPass }) => claimTask(run, deps, CLAIMS.fix, fixPass))
    .exhaustive();
  if (claim.kind === "lost") {
    run.log.info(
      { transition: claim.transition },
      "execute: status transition lost the race (already cancelled or transitioned)",
    );
    return { status: "skipped" };
  }

  // Ahead of the checks and the try, so every failure from here reaches it.
  const stream = await (deps.openExecuteStream ?? (async () => NULL_EXECUTE_STREAM))(run.taskId);
  const { session, worktreeAssignment: assignment } = await checkExecutable(task, stream, trigger);
  const exit = { repo, assignment, stream };

  try {
    const failSession = async (failure: TaskFailure): Promise<CodingExecuteResult> =>
      executeResultOf(await endExecuteFailed(run, deps, exit, failure));
    const acquired = await acquireExecuteSandbox(run, deps, { task, repo, assignment, session });
    if (acquired.isErr()) return await failSession(acquired.error);
    const container = lazySession(deps.sandbox, acquired.value);
    const ran = await runExecuteSession(run, deps, { task, repo, session, container, stream });
    return await match(ran)
      .with({ kind: "errored" }, ({ failure }) => failSession(failure))
      .with({ kind: "completed" }, ({ usage }) =>
        publishExecute(run, deps, params.inngest, { exit, usage, session }),
      )
      .exhaustive();
  } catch (err) {
    run.log.error({ err }, "coding execute failed");
    const recorded = await failTaskFromCatch(run, deps, err);
    await safeTeardownWorktree(deps, {
      repo,
      taskId: run.taskId,
      worktreeAssignment: assignment,
    }).catch(() => {});
    await deps.sandbox.deleteByTaskId(run.taskId).catch(() => {});
    // So wall_clock = deleted_at - created_at is computable for a task that
    // crashed mid-execute. A no-op when no sandbox block was persisted.
    await deps
      .runInTx((tx) => deps.store.setTaskSandboxDeletedAt(tx, run.taskId, new Date().toISOString()))
      .catch(() => {});
    await stream.fail(describeRecordedFailure(recorded)).catch(() => {});
    return executeResultOf(recorded);
  }
}
