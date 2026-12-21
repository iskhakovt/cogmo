/**
 * The `handOffToVerify` activity, the execute run's hand-off
 * (design/coding-delegation.md → Ownership): the task's containers removed
 * through their rows, then one transaction moving `executing →
 * pending_verify` under the run's token, stamping `sandbox.deleted_at` when
 * the removal was confirmed, with `coding/task/cli-done` owed. The verify run
 * creates its own container with its askpass dir mounted; a removal that
 * fails is logged, and the container is left to the reaper.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { buildCodingTaskCliDoneEvent } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import type { SandboxClient } from "../../sandbox/index.js";
import { refusedOf } from "../../temporal/store/index.js";
import { exitOfLeft, type OwnedWriteDeps, type RunOwner } from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import { isTerminalCodingTaskStatus } from "./store/index.js";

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
  const removed = await deps.sandbox.deleteByTaskId(args.taskId).then(
    () => true,
    (deleteErr: unknown) => {
      log.warn({ err: deleteErr, taskId: args.taskId }, "execute container removal unconfirmed");
      return false;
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
        exit: exitOfLeft({
          kind: "left",
          via: isTerminalCodingTaskStatus(status) ? "ended" : "moved",
          status,
        }),
      }))
      .with({ kind: "not_found" }, async (row) => ({ kind: "not_moved", exit: exitOfLeft(row) }))
      .with({ kind: "transitioned" }, async () => {
        if (removed) {
          await deps.store.setTaskSandboxDeletedAt(tx, args.taskId, new Date().toISOString());
        }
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
