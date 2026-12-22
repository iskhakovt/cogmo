/**
 * The `handOffToVerify` activity, the execute run's hand-off
 * (design/coding-delegation.md → Ownership): once the run reads itself the
 * task's owner, the task's containers removed through their rows, then one
 * transaction moving `executing →
 * pending_verify` under the run's token, stamping `sandbox.deleted_at` when
 * the removal was confirmed, with `coding/task/cli-done` owed. The verify run
 * creates its own container with its askpass dir mounted; a removal that
 * fails is logged, and the container is left to the reaper.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import type { SandboxClient } from "../../sandbox/index.js";
import { buildCodingTaskCliDoneEvent } from "../../temporal/events.js";
import { refusedOf } from "../../temporal/store/index.js";
import type { TaskStoreDeps } from "./coding-run.js";
import { confirmOwned, exitOfLeft, type OwnedWriteDeps, type RunOwner } from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import { type CodingTaskRow, isTerminalCodingTaskStatus, leftRow } from "./store/index.js";

const log = logger.child({ component: "coding.hand-off-to-verify" });

export interface HandOffToVerifyDeps extends OwnedWriteDeps {
  sandbox: Pick<SandboxClient, "deleteByTaskId">;
}

export interface HandOffToVerifyArgs extends RunOwner {
  /** The run's pass, from its trigger: 0 for the approved plan's run. */
  fixPass: number;
}

type HandOff =
  | { kind: "not_moved"; exit: RunExit }
  | { kind: "handed_off"; refused: ReturnType<typeof refusedOf> };

export async function handOffToVerify(
  deps: HandOffToVerifyDeps,
  args: HandOffToVerifyArgs,
): Promise<Result<"handed_off", RunExit>> {
  const owned = await confirmOwned(deps, args);
  if (owned.isErr()) return err(owned.error);
  const removal = await deps.sandbox.deleteByTaskId(args.taskId).then(
    () => "removed" as const,
    (deleteErr: unknown) => {
      log.warn({ err: deleteErr, taskId: args.taskId }, "execute container removal unconfirmed");
      return "unconfirmed" as const;
    },
  );
  const handOff = await deps.runInTx(async (tx): Promise<HandOff> => {
    const moved = await deps.store.transitionTaskStatus(
      tx,
      args.taskId,
      "executing",
      "pending_verify",
      { claimant: args.token },
    );
    return match(moved)
      .returnType<Promise<HandOff>>()
      .with({ kind: "stale" }, async ({ status }) => ({
        kind: "not_moved",
        exit: exitOfLeft(leftRow(status)),
      }))
      .with({ kind: "not_found" }, async (row) => ({ kind: "not_moved", exit: exitOfLeft(row) }))
      .with({ kind: "transitioned" }, async () => {
        await match(removal)
          .with("removed", () =>
            deps.store.setTaskSandboxDeletedAt(
              tx,
              args.taskId,
              args.token,
              new Date().toISOString(),
            ),
          )
          .with("unconfirmed", async () => undefined)
          .exhaustive();
        const recorded = await deps.owedEvents.record(tx, [
          buildCodingTaskCliDoneEvent({ taskId: args.taskId, fixPass: args.fixPass }),
        ]);
        return { kind: "handed_off", refused: refusedOf(recorded) };
      })
      .exhaustive();
  });
  return match(handOff)
    .returnType<Result<"handed_off", RunExit>>()
    .with({ kind: "not_moved" }, ({ exit }) => err(exit))
    .with({ kind: "handed_off" }, ({ refused }) => {
      if (refused.length > 0) log.error({ taskId: args.taskId, refused }, "cli-done refused");
      void deps.relay.wake();
      return ok("handed_off");
    })
    .exhaustive();
}

/**
 * Where a lost hand-off left the task, from one read of its row:
 * `handed_off`, the hand-off committed; otherwise `ended` (terminal, the
 * run's to clean up) or `moved` (another writer holds it).
 */
export type HandOffDisposition = "handed_off" | "ended" | "moved";

/**
 * The `readHandOff` activity: for a run whose `handOffToVerify` result was
 * lost, whether the hand-off committed and, if not, where the task went, both
 * from the one row it reads. Once the run claimed `executing`, a hand-off
 * status, a status downstream of it, a later pass's run, or a terminal row a
 * successor claimed is reachable only through this pass's hand-off. A
 * terminal row this run still claims ended before a successor took it, and is
 * the run's to clean up. A retry reads afresh, and each read is
 * self-consistent.
 */
export async function readHandOff(
  deps: TaskStoreDeps,
  args: HandOffToVerifyArgs,
): Promise<HandOffDisposition> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  // The run's claim read the row; with none, nothing is left to clean up.
  return task === undefined ? "moved" : dispositionOf(task, args);
}

function dispositionOf(
  task: Pick<CodingTaskRow, "status" | "claimedByRunId" | "presubmitFixPasses">,
  args: HandOffToVerifyArgs,
): HandOffDisposition {
  const successor = task.claimedByRunId !== null && task.claimedByRunId !== args.token;
  const notHandedOff = (): HandOffDisposition =>
    isTerminalCodingTaskStatus(task.status) ? "ended" : "moved";
  return match(task.status)
    .returnType<HandOffDisposition>()
    .with(
      P.union("pending_verify", "verifying", "pending_fix", "pushed", "pr_open"),
      () => "handed_off",
    )
    .with("executing", () =>
      successor && task.presubmitFixPasses > args.fixPass ? "handed_off" : notHandedOff(),
    )
    .with(P.union("failed", "cancelled"), () => (successor ? "handed_off" : notHandedOff()))
    .with(P.union("queued", "planning", "awaiting_approval"), notHandedOff)
    .exhaustive();
}
