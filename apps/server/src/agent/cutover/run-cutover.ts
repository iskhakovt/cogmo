import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import type { Cutover, CutoverStore } from "../store/index.js";
import type { CutoverStatusValue } from "../store/schema.js";

/** What a re-arm reads its bounds from (design/orchestration-temporal.md → Cutover → Boot). */
export interface CutoverBounds {
  /** The stop's proxy: the newest inbound or message before the row; `null` when there is none. */
  stop: Date | null;
  /** The cutover row's `created_at`. */
  cutoverAt: Date;
}

/**
 * The re-arm of one kind of work Inngest held, from Postgres. Each item it
 * re-arms carries a fixed id, so a step run twice lands once. Resolves to the
 * number of items it re-armed.
 */
export interface RearmStep {
  name: string;
  rearm(bounds: CutoverBounds): Promise<Result<number, DispatchError>>;
}

export type CutoverOutcome =
  | { kind: "rearmed"; rearmed: ReadonlyArray<{ step: string; count: number }> }
  | { kind: "already_done" };

/**
 * Why this boot's cutover failed. `rearm_refused`: the dispatcher refused a
 * re-arm, a contract bug no retry clears, and the row stays `rearming`.
 * `completed_elsewhere`: the row left `rearming` during this boot's re-arm,
 * moved by a boot that took the bootstrap lock after this boot's lock
 * session died.
 */
export type CutoverError =
  | { kind: "rearm_refused"; step: string; error: DispatchError }
  | { kind: "completed_elsewhere"; status: CutoverStatusValue };

export interface RunCutoverDeps {
  bootstrapLock: BootstrapLock;
  runInTx: Transactor;
  store: Pick<CutoverStore, "insertOrReadCutover" | "completeCutover" | "findCutoverStop">;
}

/**
 * The boot's cutover step, under the bootstrap lock: insert or read the
 * `inngest_to_temporal` row; on `rearming`, run every step in order, then
 * move the row to `done`. A boot that reads `done`, including one that waited
 * on the lock for the boot that finished it, re-arms nothing. A boot that
 * dies mid-re-arm leaves `rearming`, and the next re-arms again.
 *
 * The lock is a session lock: when its connection dies mid-re-arm, Postgres
 * releases it and another boot can re-arm and finish while this one runs on.
 * This boot then finds the row moved and returns `completed_elsewhere`.
 */
export async function runCutover(
  deps: RunCutoverDeps,
  args: { steps: ReadonlyArray<RearmStep> },
): Promise<Result<CutoverOutcome, CutoverError>> {
  return deps.bootstrapLock(async () => {
    const cutover = await deps.runInTx((tx) =>
      deps.store.insertOrReadCutover(tx, "inngest_to_temporal"),
    );
    return match(cutover.status)
      .with(
        "done",
        async (): Promise<Result<CutoverOutcome, CutoverError>> => ok({ kind: "already_done" }),
      )
      .with("rearming", () => rearm(deps, cutover, args.steps))
      .exhaustive();
  });
}

async function rearm(
  deps: RunCutoverDeps,
  cutover: Cutover,
  steps: ReadonlyArray<RearmStep>,
): Promise<Result<CutoverOutcome, CutoverError>> {
  const stop = await deps.runInTx((tx) => deps.store.findCutoverStop(tx, cutover.createdAt));
  const bounds: CutoverBounds = { stop, cutoverAt: cutover.createdAt };
  const rearmed: Array<{ step: string; count: number }> = [];
  for (const step of steps) {
    const result = await step.rearm(bounds);
    if (result.isErr()) return err({ kind: "rearm_refused", step: step.name, error: result.error });
    rearmed.push({ step: step.name, count: result.value });
  }
  const moved = await deps.runInTx((tx) => deps.store.completeCutover(tx, cutover.id));
  return match(moved)
    .with(
      { kind: "transitioned" },
      (): Result<CutoverOutcome, CutoverError> => ok({ kind: "rearmed", rearmed: [...rearmed] }),
    )
    .with({ kind: "stale" }, ({ status }): Result<CutoverOutcome, CutoverError> => {
      // Logged here as well as returned: the lock's unlock rejects on the
      // dead connection and that rejection replaces this result.
      logger.error({ cutoverId: cutover.id, status }, "cutover completed by another boot");
      return err({ kind: "completed_elsewhere", status });
    })
    .exhaustive();
}
