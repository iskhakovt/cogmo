import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import type { Cutover, CutoverStore } from "../store/index.js";
import type { CutoverKindValue, CutoverStatusValue } from "../store/schema.js";
import type { OtherNamespace } from "./check-namespace.js";
import { type Handover, readHandover } from "./handover.js";
import { behindHandoverFence, type HandoverFence } from "./handover-fence.js";
import { handoverStanding } from "./handover-standing.js";

/**
 * The re-arm of one kind of work the lost engine held, from Postgres. A boot
 * that dies mid-re-arm leaves the next one every step to run again, so each
 * item carries an id or a guard that lands it once. Resolves to the number of
 * items it re-armed.
 */
export interface RearmStep {
  name: string;
  rearm(handover: Handover): Promise<Result<number, DispatchError>>;
}

export type CutoverOutcome =
  | {
      kind: "rearmed";
      cutoverKind: CutoverKindValue;
      rearmed: ReadonlyArray<{ step: string; count: number }>;
    }
  | { kind: "already_done" };

/**
 * Why this boot's cutover failed. `other_namespace`: the work was handed to
 * another namespace than this boot's, and nothing was written or sent.
 * `rearm_refused`: the dispatcher refused a re-arm, a contract bug no retry
 * clears, and the row stays `rearming`. `completed_elsewhere`: the row left
 * `rearming` during this boot's re-arm, moved by a boot or a rebuild that took
 * the bootstrap lock after this boot's lock session died; the step that found
 * it wrote nothing.
 */
export type CutoverError =
  | OtherNamespace
  | { kind: "rearm_refused"; step: string; error: DispatchError }
  | { kind: "completed_elsewhere"; status: CutoverStatusValue };

export interface RunCutoverDeps {
  bootstrapLock: BootstrapLock;
  runInTx: Transactor;
  store: Pick<
    CutoverStore,
    "insertOrReadCutover" | "completeCutover" | "findCutoverStop" | "shareCutoverStatus"
  >;
}

/** The steps, each writing through the fence it is given, in the order they run. */
type FencedSteps = (fence: HandoverFence) => ReadonlyArray<RearmStep>;

/**
 * The boot's cutover step, under the bootstrap lock, for a boot connected to
 * the namespace `namespaceId`: insert the first row or read the current one;
 * on `rearming`, run every step in order, then move the row to `done`. A boot
 * that reads `done`, including one that waited on the lock for the boot that
 * finished it, re-arms nothing. A boot that dies mid-re-arm leaves `rearming`,
 * and the next re-arms again.
 *
 * The lock is a session lock: when its connection dies mid-re-arm, Postgres
 * releases it and another boot can re-arm and finish while this one runs on.
 * The fence then stops this one at its next write (`handover-fence.ts`), and
 * its own move to `done` misses; either returns `completed_elsewhere`.
 */
export async function runCutover(
  deps: RunCutoverDeps,
  args: { namespaceId: string; steps: FencedSteps },
): Promise<Result<CutoverOutcome, CutoverError>> {
  return deps.bootstrapLock(async () => {
    const current = await deps.runInTx((tx) =>
      deps.store.insertOrReadCutover(tx, args.namespaceId),
    );
    return match(handoverStanding(current, args.namespaceId))
      .returnType<Promise<Result<CutoverOutcome, CutoverError>>>()
      .with({ at: "done" }, async () => ok({ kind: "already_done" }))
      .with({ at: "rearming" }, ({ cutover }) => rearm(deps, cutover, args.steps))
      .with({ at: "elsewhere" }, async ({ cutover }) =>
        err({
          kind: "other_namespace",
          handedTo: cutover.namespaceId,
          connectedTo: args.namespaceId,
        }),
      )
      .with({ at: "none" }, () => {
        throw new Error("the cutover's insert left no current row");
      })
      .exhaustive();
  });
}

async function rearm(
  deps: RunCutoverDeps,
  cutover: Cutover,
  steps: FencedSteps,
): Promise<Result<CutoverOutcome, CutoverError>> {
  const handover = await deps.runInTx((tx) => readHandover(tx, deps.store, cutover));
  const ran = await behindHandoverFence(deps, cutover.id, (fence) =>
    runSteps(steps(fence), handover),
  );
  if (ran.isErr()) return completedElsewhere(cutover.id, ran.error);
  if (ran.value.isErr()) return err(ran.value.error);
  const rearmed = ran.value.value;
  const moved = await deps.runInTx((tx) => deps.store.completeCutover(tx, cutover.id));
  return match(moved)
    .with(
      { kind: "transitioned" },
      (): Result<CutoverOutcome, CutoverError> =>
        ok({ kind: "rearmed", cutoverKind: cutover.kind, rearmed }),
    )
    .with({ kind: "stale" }, ({ status }) => completedElsewhere(cutover.id, status))
    .exhaustive();
}

async function runSteps(
  steps: ReadonlyArray<RearmStep>,
  handover: Handover,
): Promise<Result<ReadonlyArray<{ step: string; count: number }>, CutoverError>> {
  const rearmed: Array<{ step: string; count: number }> = [];
  for (const step of steps) {
    const result = await step.rearm(handover);
    if (result.isErr()) return err({ kind: "rearm_refused", step: step.name, error: result.error });
    rearmed.push({ step: step.name, count: result.value });
  }
  return ok(rearmed);
}

function completedElsewhere(
  cutoverId: string,
  status: CutoverStatusValue,
): Result<CutoverOutcome, CutoverError> {
  // Logged here as well as returned: the lock's unlock rejects on the dead
  // connection and that rejection replaces this result.
  logger.error({ cutoverId, status }, "cutover moved by another process");
  return err({ kind: "completed_elsewhere", status });
}
