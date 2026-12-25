/**
 * The coding tasks' re-arm (design/coding-delegation.md → Cutover re-arm),
 * over the tasks created before the handover, for the statuses whose run
 * is on Temporal:
 *
 * - `queued`: its `coding/task/start`, which starts the plan run and the
 *   progress follow; with no coding sandbox configured, `cutover_abandoned`,
 *   since no run could plan it;
 * - `planning`: `cutover_abandoned`, its `task-failed` owed with it, since
 *   a second plan would bill a full session again;
 * - `awaiting_approval`, unstamped, from a user: `coding-progress` alone, so
 *   the renderer posts the plan's keyboard from the row once the channels
 *   start;
 * - `awaiting_approval`, stamped, or unstamped from a trigger with no
 *   interactive gate: the gate cleared (`approvePlanIfPending`), then its
 *   `coding/task/plan-approved` at the row's stamp;
 * - `executing`: `cutover_abandoned`, since a second session would bill
 *   the execute session again;
 * - `pending_fix`: the task's containers removed and its askpass dir
 *   released, the cleanup its verify run ran after the hand-back, then its
 *   `coding/task/presubmit-refused` at the row's pass;
 * - `pending_verify`: the task's containers removed, `deleted_at` stamped
 *   under the parked claimant once none is left, then its
 *   `coding/task/cli-done` at the row's pass;
 * - `verifying`: the task's containers removed, `deleted_at` stamped as for
 *   `pending_verify`, and its askpass dir released, then `cutover_abandoned`;
 * - `pushed`: the same cleanup and an open PR from the task's branch
 *   attached, then `cutover_abandoned`.
 *
 * With no coding sandbox configured, a task waiting on a run has its askpass
 * dir released and is `cutover_abandoned`, since no run could take it. Every
 * item uses its normal path's id, so a re-run lands once, and the claims make
 * a repeated trigger safe. Resolves to the number of tasks re-armed.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import { cleanupAskpass } from "../../sandbox/askpass.js";
import type { SandboxClient } from "../../sandbox/index.js";
import {
  buildCodingTaskCliDoneEvent,
  buildCodingTaskFailedEvent,
  buildCodingTaskPlanApprovedEvent,
  buildCodingTaskPresubmitRefusedEvent,
  buildCodingTaskStartEvent,
} from "../../temporal/events.js";
import type { DispatchError, Dispatcher } from "../../temporal/flow/dispatcher.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import { loadTaskAndRepo } from "../coding/coding-run.js";
import { attachOpenTaskPr, type GitHubDeps } from "../coding/open-pr.js";
import { planGateEmission } from "../coding/plan-gate.js";
import type { RepoIdentityDeps } from "../coding/repo-identity.js";
import type { CutoverTask } from "../coding/store/index.js";
import type { Handover } from "./handover.js";
import type { HandoverFence } from "./handover-fence.js";

const log = logger.child({ component: "cutover.coding" });

/** `secretsStore` holds the GitHub identity a `pushed` task's PR lookup runs under. */
export interface RearmCodingTasksDeps extends RepoIdentityDeps, GitHubDeps {
  owedEvents: Pick<OwedEventStore, "record">;
  /** Each effect of a teardown runs behind it: the task may be a live run's by then. */
  fence: HandoverFence;
  /** The dispatcher on the Temporal client: the re-arm reaches Temporal alone. */
  dispatcher: Pick<Dispatcher, "emit" | "startRun">;
  /** The coding sandbox a plan or execute run would take a task into, with the askpass root a verify run used. */
  codingSandbox: CodingSandboxAtCutover;
}

export type CodingSandboxAtCutover =
  | { kind: "configured"; sandbox: Pick<SandboxClient, "deleteByTaskId">; askpassBaseDir: string }
  | {
      kind: "absent";
      /** The askpass root a verify run used before the sandbox was unconfigured. */
      askpassBaseDir: string;
    };

export async function rearmCodingTasks(
  deps: RearmCodingTasksDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const tasks = await deps.runInTx((tx) => deps.store.listTasksForCutover(tx, handover.createdAt));
  let rearmed = 0;
  for (const task of tasks) {
    const result = await rearm(deps, task);
    if (result.isErr()) return err(result.error);
    if (result.value) rearmed++;
  }
  return ok(rearmed);
}

/** One task's re-arm; `false` for a status this re-arm leaves alone. */
function rearm(
  deps: RearmCodingTasksDeps,
  task: CutoverTask,
): Promise<Result<boolean, DispatchError>> {
  const start = buildCodingTaskStartEvent({ taskId: task.id });
  /** The trigger of a run that takes the task into the sandbox, or the abandon without one. */
  const sandboxed = (
    trigger: (
      sandbox: Extract<CodingSandboxAtCutover, { kind: "configured" }>,
    ) => Promise<Result<boolean, DispatchError>>,
  ) =>
    match(deps.codingSandbox)
      .returnType<Promise<Result<boolean, DispatchError>>>()
      .with({ kind: "configured" }, trigger)
      .with({ kind: "absent" }, async ({ askpassBaseDir }) => {
        await releaseAskpass(deps, askpassBaseDir, task.id);
        await abandon(deps, task.id);
        return ok(true);
      })
      .exhaustive();
  return (
    match(task)
      .returnType<Promise<Result<boolean, DispatchError>>>()
      .with({ status: "queued" }, () =>
        sandboxed(async () => (await deps.dispatcher.emit([start])).map(() => true)),
      )
      .with({ status: P.union("planning", "executing") }, async () => {
        await abandon(deps, task.id);
        return ok(true);
      })
      .with(
        { status: "awaiting_approval", planApprovedAt: null, triggerSource: "user" },
        async () => (await deps.dispatcher.startRun("coding-progress", start)).map(() => true),
      )
      // No interactive gate: the plan run's hand-off would have cleared it.
      .with(
        {
          status: "awaiting_approval",
          planApprovedAt: null,
          triggerSource: P.union("evolution", "signal_pipeline", "skill_draft"),
        },
        () => sandboxed(() => approve(deps, task.id)),
      )
      .with({ status: "awaiting_approval", planApprovedAt: P.nonNullable }, () =>
        sandboxed(() => approve(deps, task.id)),
      )
      .with({ status: "pending_fix" }, () =>
        sandboxed((configured) => grantFix(deps, configured, task)),
      )
      .with({ status: "pending_verify" }, () =>
        sandboxed((configured) => grantVerify(deps, configured, task)),
      )
      .with({ status: "verifying" }, () =>
        sandboxed(async (configured) => {
          await releaseParked(deps, configured, task);
          await abandon(deps, task.id);
          return ok(true);
        }),
      )
      .with({ status: "pushed" }, async () => {
        const { task: row, repo } = await loadTaskAndRepo(deps, task.id);
        // No activity to cancel it: each request's own deadline bounds the lookup.
        const prNumber = await attachOpenTaskPr(deps, row, repo, new AbortController().signal);
        if (prNumber !== null) log.info({ taskId: task.id, prNumber }, "cutover: PR attached");
        return sandboxed(async (configured) => {
          await releaseParked(deps, configured, task);
          await abandon(deps, task.id);
          return ok(true);
        });
      })
      .with({ status: P.union("pr_open", "failed", "cancelled") }, async () => ok(false))
      .exhaustive()
  );
}

/**
 * The gate cleared and its trigger sent: a stamped task's stamp is reused,
 * an unstamped one is stamped now, as the plan run's hand-off does. A task
 * no longer pending owes nothing.
 */
async function approve(
  deps: RearmCodingTasksDeps,
  taskId: string,
): Promise<Result<boolean, DispatchError>> {
  const mintedAt = new Date();
  const approval = await deps.runInTx((tx) =>
    deps.store.approvePlanIfPending(tx, taskId, mintedAt),
  );
  const emission = planGateEmission(approval, mintedAt);
  if (emission === null) return ok(false);
  const approved = buildCodingTaskPlanApprovedEvent({ taskId, approvedAt: emission.approvedAt });
  return (await deps.dispatcher.emit([approved])).map(() => true);
}

/**
 * The hand-back's cleanup, then the fix pass's trigger. A removal that fails
 * is logged: the fix pass's create removes the task's containers first, and
 * fails the task if it can't.
 */
async function grantFix(
  deps: RearmCodingTasksDeps,
  configured: Extract<CodingSandboxAtCutover, { kind: "configured" }>,
  task: CutoverTask,
): Promise<Result<boolean, DispatchError>> {
  await releaseSandbox(deps, configured, task.id);
  const refused = buildCodingTaskPresubmitRefusedEvent({
    taskId: task.id,
    fixPass: task.presubmitFixPasses,
  });
  return (await deps.dispatcher.emit([refused])).map(() => true);
}

/** The execute run's hand-off cleanup, then the verify run's trigger. */
async function grantVerify(
  deps: RearmCodingTasksDeps,
  configured: Extract<CodingSandboxAtCutover, { kind: "configured" }>,
  task: CutoverTask,
): Promise<Result<boolean, DispatchError>> {
  await releaseParked(deps, configured, task);
  const done = buildCodingTaskCliDoneEvent({ taskId: task.id, fixPass: task.presubmitFixPasses });
  return (await deps.dispatcher.emit([done])).map(() => true);
}

/** The task's containers removed, false when unconfirmed, and its askpass dir released. */
async function releaseSandbox(
  deps: RearmCodingTasksDeps,
  configured: Extract<CodingSandboxAtCutover, { kind: "configured" }>,
  taskId: string,
): Promise<boolean> {
  const removed = await configured.sandbox.deleteByTaskId(taskId, deps.fence).then(
    () => true,
    async (deleteErr: unknown) => {
      // A teardown the fence stopped isn't a removal that failed.
      await deps.fence.check();
      log.warn({ err: deleteErr, taskId }, "cutover: task container removal unconfirmed");
      return false;
    },
  );
  await releaseAskpass(deps, configured.askpassBaseDir, taskId);
  return removed;
}

async function releaseAskpass(
  deps: RearmCodingTasksDeps,
  baseDir: string,
  rootTaskId: string,
): Promise<void> {
  await deps.fence.check();
  cleanupAskpass({ baseDir, rootTaskId });
}

/**
 * The task's containers removed and its askpass dir, which holds the PAT,
 * released. The `deleted_at` stamp is guarded by the row's claimant; a
 * removal that fails is logged and leaves it unstamped, and the containers
 * to the reaper.
 */
async function releaseParked(
  deps: RearmCodingTasksDeps,
  configured: Extract<CodingSandboxAtCutover, { kind: "configured" }>,
  task: CutoverTask,
): Promise<void> {
  const removed = await releaseSandbox(deps, configured, task.id);
  const claimant = task.claimedByRunId;
  if (removed && claimant !== null) {
    await deps.runInTx((tx) =>
      deps.store.setTaskSandboxDeletedAt(tx, task.id, claimant, new Date().toISOString()),
    );
  }
}

/** `cutover_abandoned`, with `task-failed` owed; a task already terminal keeps its status. */
async function abandon(deps: RearmCodingTasksDeps, taskId: string): Promise<void> {
  const failure = { reason: "cutover_abandoned", detail: "" } as const;
  const refused = await deps.runInTx(async (tx) => {
    const written = await deps.store.failTaskIfNonTerminal(tx, taskId, failure);
    return match(written)
      .with({ kind: "failed" }, async () =>
        refusedOf(
          await deps.owedEvents.record(tx, [
            buildCodingTaskFailedEvent({ taskId, reason: failure.reason }),
          ]),
        ),
      )
      .with({ kind: "already_terminal" }, { kind: "not_found" }, async () => [])
      .exhaustive();
  });
  if (refused.length > 0) log.error({ taskId, refused }, "cutover: task-failed refused");
}
