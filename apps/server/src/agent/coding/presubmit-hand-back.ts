/**
 * The verify run's activities after its sessions (design/coding-delegation.md →
 * Activities, Skills-repo pre-submit → The fix pass): `releaseVerifySandbox`,
 * the run's container and askpass dir released ahead of the pre-submit or the
 * hand-back; `handBackForFix`, the hand-back of a failed suite or a refused
 * tip, whose transaction records
 * `coding/task/presubmit-refused` owed, the fix pass's trigger; and
 * `failPresubmit`, the failure the row's verdict stands for. The release
 * comes first, so it never removes the container the fix pass creates.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import { cleanupAskpass } from "../../sandbox/askpass.js";
import type { SandboxClient } from "../../sandbox/index.js";
import { buildCodingTaskPresubmitRefusedEvent } from "../../temporal/events.js";
import { refusedOf } from "../../temporal/store/index.js";
import { loadTaskAndRepo } from "./coding-run.js";
import {
  exitOfLeft,
  failedExit,
  fenceEffect,
  type OwnedWriteDeps,
  type RunOwner,
} from "./fail-owned-task.js";
import { presubmitFailure } from "./presubmit-stage.js";
import type { RunExit } from "./run-exit.js";
import { type CodingTaskStatus, leftRow } from "./store/index.js";
import { removeVerifyScratch } from "./verify-scratch.js";

const log = logger.child({ component: "coding.presubmit-hand-back" });

export interface ReleaseVerifySandboxDeps extends OwnedWriteDeps {
  sandbox: Pick<SandboxClient, "deleteByTaskId">;
  askpassBaseDir: string;
}

/**
 * The `releaseVerifySandbox` activity: behind the fence, the task's
 * containers removed through their rows; behind it again, the askpass dir
 * released and, once the removal is confirmed, the scratch directory removed.
 * A removal that fails is logged, and the container is left to the
 * next create, which removes the task's containers before it creates, or the
 * reaper. An attempt past its timeout, or one whose run no longer owns the
 * task, removes nothing more, so it never takes the exit's salvage container
 * or askpass dir; a stall inside the removal itself is the window left.
 */
export async function releaseVerifySandbox(
  deps: ReleaseVerifySandboxDeps,
  args: RunOwner,
  signal: AbortSignal,
): Promise<Result<"released", RunExit>> {
  const owned = await fenceEffect(deps, args, signal);
  if (owned.isErr()) return err(owned.error);
  const removed = await deps.sandbox.deleteByTaskId(args.taskId).then(
    () => true,
    (deleteErr: unknown) => {
      log.warn({ err: deleteErr, taskId: args.taskId }, "verify container removal unconfirmed");
      return false;
    },
  );
  // After the removal, which also wipes the bind-mount source: the release
  // is idempotent, and removes the dir when the removal failed.
  const stillOwned = await fenceEffect(deps, args, signal);
  if (stillOwned.isErr()) return err(stillOwned.error);
  cleanupAskpass({ baseDir: deps.askpassBaseDir, rootTaskId: args.taskId });
  if (removed) {
    const { task } = await loadTaskAndRepo(deps, args.taskId);
    if (task.worktreeAssignment?.type === "host-path") {
      await removeVerifyScratch(task.worktreeAssignment.worktreePath);
    }
  }
  return ok("released");
}

export interface HandBackForFixArgs extends RunOwner {
  /** The run's pass, from its trigger; the hand-back grants `fixPass + 1`. */
  fixPass: number;
}

/**
 * The `handBackForFix` activity: `verifying → pending_fix` under the run's
 * token at pass `fixPass`, its own refusal or failed suite on the row, the
 * verify output cleared, with `presubmit-refused` for pass `fixPass + 1` owed in the
 * transaction. The run decided `hand_back` on the verdict it wrote, so a row
 * it still claims at `verifying` that refuses the move is an invariant
 * violation. A repeat whose earlier attempt committed returns its success and
 * writes nothing ({@link handedBackEarlier}).
 */
export async function handBackForFix(
  deps: OwnedWriteDeps,
  args: HandBackForFixArgs,
): Promise<Result<"handed_off", RunExit>> {
  const handedBack = await deps.runInTx(async (tx) => {
    const moved = await deps.store.transitionTaskPendingFix(tx, args.taskId, {
      runId: args.token,
      fixPass: args.fixPass,
    });
    return match(moved)
      .returnType<Promise<Result<"handed_off", RunExit>>>()
      .with({ kind: "transitioned" }, async () => {
        const recorded = await deps.owedEvents.record(tx, [
          buildCodingTaskPresubmitRefusedEvent({ taskId: args.taskId, fixPass: args.fixPass + 1 }),
        ]);
        const refused = refusedOf(recorded);
        if (refused.length > 0) {
          log.error({ taskId: args.taskId, refused }, "presubmit-refused refused");
        }
        return ok("handed_off");
      })
      .with({ kind: "stale", status: "verifying", claimedByRunId: args.token }, ({ fixPasses }) => {
        throw new Error(
          `coding task ${args.taskId} at verifying with ${fixPasses} fix passes refused this run's hand-back at pass ${args.fixPass}`,
        );
      })
      .with({ kind: "stale" }, async (row) =>
        handedBackEarlier(row, args) ? ok("handed_off") : err(exitOfLeft(leftRow(row.status))),
      )
      .with({ kind: "not_found" }, async (row) => err(exitOfLeft(row)))
      .exhaustive();
  });
  // After the commit, so the relay finds the owed trigger.
  if (handedBack.isOk()) void deps.relay.wake();
  return handedBack;
}

/**
 * Whether a row that refused the move shows this run's own earlier hand-back.
 * The claim pins the count at the run's pass and only its hand-back moves it.
 * A row that ended under the run's token, before a fix pass took it, is the
 * run's to clean up, so it reads as left.
 */
function handedBackEarlier(
  row: { status: CodingTaskStatus; fixPasses: number; claimedByRunId: string | null },
  args: HandBackForFixArgs,
): boolean {
  if (row.fixPasses <= args.fixPass) return false;
  const own = row.claimedByRunId === args.token;
  return match(row.status)
    .with("pending_fix", () => true)
    .with(
      P.union(
        "queued",
        "planning",
        "awaiting_approval",
        "executing",
        "pending_verify",
        "verifying",
        "pushed",
        "pr_open",
        "failed",
        "cancelled",
      ),
      () => !own,
    )
    .exhaustive();
}

/** The `failPresubmit` activity: the failure the row's verdict stands for, under the run's token. */
export async function failPresubmit(
  deps: OwnedWriteDeps,
  args: RunOwner,
): Promise<Result<never, RunExit>> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  // The run's claim read the row.
  if (task === undefined) throw new Error(`coding task ${args.taskId} vanished under its run`);
  return failedExit(deps, args, presubmitFailure(task.presubmitVerdict));
}
