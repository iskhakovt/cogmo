/**
 * The watch over a long coding activity (design/coding-delegation.md →
 * Activities → Long activities heartbeat and watch the row): the task's
 * status and claimant, read on entry and every `intervalMs`, abort the work's
 * signal once the run no longer owns the task. The work's signal also aborts
 * on Temporal's cancellation. After an abort the work's own outcome is
 * dropped: the watch's abort is the run's `left` exit, Temporal's a
 * `CancelledFailure` for the worker to report.
 */

import { CancelledFailure } from "@temporalio/common";
import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { RunOwner } from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import {
  type CodingStore,
  type CodingTaskStatus,
  isTerminalCodingTaskStatus,
} from "./store/index.js";

const log = logger.child({ component: "coding.task-watch" });

/** How often a long activity re-reads its task. */
export const TASK_WATCH_INTERVAL_MS = 10_000;

export interface TaskWatchDeps {
  runInTx: Transactor;
  store: Pick<CodingStore, "getTaskClaim">;
}

export interface WatchedRun extends RunOwner {
  /** The statuses the run owns the task at. */
  live: ReadonlyArray<CodingTaskStatus>;
}

type Left = Extract<RunExit, { kind: "left" }>;

export async function watchedWork<T>(
  deps: TaskWatchDeps,
  run: WatchedRun,
  bounds: { cancellation: AbortSignal; intervalMs: number },
  work: (signal: AbortSignal) => Promise<T>,
): Promise<Result<T, Left>> {
  const entry = await read(deps, run);
  if (entry.kind === "vanished")
    throw new Error(`coding task ${run.taskId} vanished under its run`);
  if (entry.kind === "left") return err(entry.exit);
  if (bounds.cancellation.aborted) throw new CancelledFailure("coding activity cancelled");
  const watch = new AbortController();
  // Mutated by the timer's reads; one read is in flight at a time.
  const state: { left: Left | null; reading: boolean } = { left: null, reading: false };
  const timer = setInterval(() => {
    if (state.reading || state.left !== null) return;
    state.reading = true;
    void read(deps, run)
      .then((verdict) => {
        if (verdict.kind !== "left") return;
        state.left = verdict.exit;
        watch.abort();
      })
      .finally(() => {
        state.reading = false;
      });
  }, bounds.intervalMs);
  const signal = AbortSignal.any([watch.signal, bounds.cancellation]);
  const settled = await work(signal).then(
    (value) => ({ kind: "returned" as const, value }),
    (thrown: unknown) => ({ kind: "threw" as const, thrown }),
  );
  clearInterval(timer);
  if (state.left !== null) return err(state.left);
  if (bounds.cancellation.aborted) throw new CancelledFailure("coding activity cancelled");
  if (settled.kind === "threw") throw settled.thrown;
  return ok(settled.value);
}

type Verdict =
  { kind: "owned" } | { kind: "left"; exit: Left } | { kind: "unread" } | { kind: "vanished" };

/** One read of the task's ownership; a failed read changes nothing. */
async function read(deps: TaskWatchDeps, run: WatchedRun): Promise<Verdict> {
  const row = await deps
    .runInTx((tx) => deps.store.getTaskClaim(tx, run.taskId))
    .catch((readErr: unknown) => {
      log.warn({ err: readErr, taskId: run.taskId }, "task watch read failed");
      return null;
    });
  if (row === null) return { kind: "unread" };
  if (row === undefined) return { kind: "vanished" };
  if (row.claimedByRunId === run.token && run.live.includes(row.status)) return { kind: "owned" };
  const via = isTerminalCodingTaskStatus(row.status) ? "ended" : "moved";
  return { kind: "left", exit: { kind: "left", via, status: row.status } };
}
