/**
 * A Temporal run's failure write (design/coding-delegation.md → Ownership):
 * `failed` with the masked failure iff the run's token still owns the task,
 * and `coding/task/failed` owed in the same transaction. The relay is woken
 * after the commit.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildCodingTaskFailedEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { RunExit } from "./run-exit.js";
import {
  type CodingStore,
  type FailOwnedResult,
  leftRow,
  ownsTask,
  type TaskLeftRow,
} from "./store/index.js";
import { maskTaskFailure } from "./task-failure.js";
import type { TaskFailure } from "./types.js";

const log = logger.child({ component: "coding.fail-owned-task" });

/** The handles every owned write of a Temporal run takes. */
export interface OwnedWriteDeps {
  runInTx: Transactor;
  store: CodingStore;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/** The run, as every owned write names it. */
export interface RunOwner {
  taskId: string;
  /** `<workflowId>@<runId>`, stamped by the run's claim. */
  token: string;
}

export async function failOwnedTask(
  deps: OwnedWriteDeps,
  owner: RunOwner,
  failure: TaskFailure,
): Promise<FailOwnedResult> {
  const masked = maskTaskFailure(failure);
  const { result, refused } = await deps.runInTx(async (tx) => {
    const result = await deps.store.failTaskIfOwned(tx, owner.taskId, owner.token, masked);
    const refused = await match(result)
      .with({ kind: "failed" }, () =>
        deps.owedEvents
          .record(tx, [buildCodingTaskFailedEvent({ taskId: owner.taskId, reason: masked.reason })])
          .then(refusedOf),
      )
      .with({ kind: "ours" }, { kind: "left" }, { kind: "not_found" }, async () => [])
      .exhaustive();
    return { result, refused };
  });
  if (refused.length > 0) log.error({ taskId: owner.taskId, refused }, "task-failed refused");
  match(result)
    .with({ kind: "failed" }, () => void deps.relay.wake())
    .with({ kind: "ours" }, { kind: "left" }, { kind: "not_found" }, () => undefined)
    .exhaustive();
  return result;
}

/** A failure recorded at source, as the run's exit. */
export async function failedExit(
  deps: OwnedWriteDeps,
  owner: RunOwner,
  failure: TaskFailure,
): Promise<Result<never, RunExit>> {
  return err(exitOfFailure(await failOwnedTask(deps, owner, failure), failure));
}

/**
 * The run's ownership, read before a destructive operation that no guarded
 * write covers, such as removing the task's containers. A successor takes the
 * task only after this run's own hand-off, so a run that reads itself the
 * owner here holds the task until its next write.
 */
export async function confirmOwned(
  deps: Pick<OwnedWriteDeps, "runInTx" | "store">,
  owner: RunOwner,
): Promise<Result<void, RunExit>> {
  const row = await deps.runInTx((tx) => deps.store.getTaskClaim(tx, owner.taskId));
  if (row === undefined) return err(exitOfLeft({ kind: "not_found" }));
  return ownsTask(row, owner.token) ? ok(undefined) : err(exitOfLeft(leftRow(row.status)));
}

/**
 * The fence immediately before an external effect no guarded write covers
 * (design/coding-delegation.md → Late attempts): the run's ownership, read
 * while the activity's attempt is still live. An attempt the server has
 * timed out, whose signal a heartbeat has aborted, throws the signal's reason
 * and acts no further; the run has already moved to its exit.
 */
export async function fenceEffect(
  deps: Pick<OwnedWriteDeps, "runInTx" | "store">,
  owner: RunOwner,
  signal: AbortSignal,
): Promise<Result<void, RunExit>> {
  signal.throwIfAborted();
  const owned = await confirmOwned(deps, owner);
  signal.throwIfAborted();
  return owned;
}

/** An owned field write's result: written, or the run's exit. */
export function ownedWrite(written: { kind: "written" } | TaskLeftRow): Result<void, RunExit> {
  return match(written)
    .returnType<Result<void, RunExit>>()
    .with({ kind: "written" }, () => ok(undefined))
    .with({ kind: "left" }, { kind: "not_found" }, (row) => err(exitOfLeft(row)))
    .exhaustive();
}

/** A failure write's result as the run's exit. */
export function exitOfFailure(result: FailOwnedResult, failure: TaskFailure): RunExit {
  return match(result)
    .returnType<RunExit>()
    .with({ kind: "failed" }, () => ({ kind: "recorded", reason: failure.reason }))
    .with({ kind: "ours" }, ({ reason }) => ({ kind: "recorded", reason }))
    .with({ kind: "left" }, { kind: "not_found" }, (row) => exitOfLeft(row))
    .exhaustive();
}

/**
 * Where a task went when an owned write matched nothing. A missing row is
 * an invariant violation: the run's claim read it.
 */
export function exitOfLeft(row: TaskLeftRow): RunExit {
  return match(row)
    .returnType<RunExit>()
    .with({ kind: "left" }, ({ via, status }) => ({ kind: "left", via, status }))
    .with({ kind: "not_found" }, () => {
      throw new Error("a claimed coding task vanished");
    })
    .exhaustive();
}
