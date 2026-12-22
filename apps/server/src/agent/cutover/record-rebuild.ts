/**
 * `cogmo temporal rebuild` (design/temporal-rebuild.md → The command): record
 * that this database's work is handed to a new, empty Temporal namespace, for
 * the next boot to re-arm. It sends nothing.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Transaction, Transactor } from "../../db/index.js";
import type { CurrentCutover, CutoverStore } from "../store/index.js";
import type { StepCounts } from "./count-handover-work.js";
import { type Handover, readHandover } from "./handover.js";
import { handoverStanding } from "./handover-standing.js";

/** The namespace the command is connected to. */
export interface RebuildNamespace {
  /** The id the server minted when the namespace was registered. */
  id: string;
  /** The workflows, closed ones included, and the Schedules it holds. */
  contents(): Promise<{ workflows: number; schedules: number }>;
}

export interface RecordRebuildDeps {
  bootstrapLock: BootstrapLock;
  runInTx: Transactor;
  store: Pick<
    CutoverStore,
    | "findCurrentCutover"
    | "findCutoverTo"
    | "supersedeCutover"
    | "insertRebuild"
    | "findCutoverStop"
  >;
  /** Connects behind the boot's Temporal check, whose refusal it throws, and closes after `use`. */
  withNamespace<T>(use: (namespace: RebuildNamespace) => Promise<T>): Promise<T>;
  /** How many connections a running `serve` holds on this database. */
  countServeConnections(): Promise<number>;
  countWork(tx: Transaction, handover: Handover): Promise<StepCounts>;
}

export type RebuildOutcome =
  | { kind: "recorded"; cutoverId: string; namespaceId: string; counts: StepCounts }
  /** An earlier run recorded it, and no boot has finished the re-arm. */
  | { kind: "already_recorded"; namespaceId: string };

export type RebuildRefusal =
  | { kind: "never_handed_over" }
  | { kind: "serve_running" }
  /** The namespace holds this database's live work. */
  | { kind: "namespace_in_force"; namespaceId: string }
  /** An earlier rebuild left the namespace. */
  | { kind: "namespace_superseded"; namespaceId: string }
  | { kind: "namespace_not_empty"; namespaceId: string; workflows: number; schedules: number };

export async function recordRebuild(
  deps: RecordRebuildDeps,
): Promise<Result<RebuildOutcome, RebuildRefusal>> {
  return deps.bootstrapLock(() =>
    deps.withNamespace(async (namespace) => {
      if ((await deps.countServeConnections()) > 0) return err({ kind: "serve_running" });
      for (;;) {
        const answer = await decide(deps, namespace);
        // The rows moved under a lost lock; what they say now is the answer.
        if (answer !== "rows_moved") return answer;
      }
    }),
  );
}

type Answer = Result<RebuildOutcome, RebuildRefusal>;

/** One read of the rows and the write they allow. */
async function decide(
  deps: RecordRebuildDeps,
  namespace: RebuildNamespace,
): Promise<Answer | "rows_moved"> {
  const { id: namespaceId } = namespace;
  const { current, earlier } = await deps.runInTx(async (tx) => ({
    current: await deps.store.findCurrentCutover(tx),
    earlier: await deps.store.findCutoverTo(tx, namespaceId),
  }));
  return match(handoverStanding(current, namespaceId))
    .returnType<Promise<Answer | "rows_moved">>()
    .with({ at: "none" }, async () => err({ kind: "never_handed_over" }))
    .with({ at: "rearming" }, async () => ok({ kind: "already_recorded", namespaceId }))
    .with({ at: "done" }, async () => err({ kind: "namespace_in_force", namespaceId }))
    .with({ at: "elsewhere" }, async ({ cutover }) => {
      if (earlier !== undefined) return err({ kind: "namespace_superseded", namespaceId });
      const contents = await namespace.contents();
      if (contents.workflows > 0 || contents.schedules > 0) {
        return err({ kind: "namespace_not_empty", namespaceId, ...contents });
      }
      return replace(deps, cutover, namespaceId);
    })
    .exhaustive();
}

/**
 * Supersede `current` and insert the row that names `namespaceId`, in one
 * transaction with the counts of what its boot will re-arm.
 */
async function replace(
  deps: RecordRebuildDeps,
  current: CurrentCutover,
  namespaceId: string,
): Promise<Answer | "rows_moved"> {
  // Thrown through the transaction to roll both writes back; caught below alone.
  const moved = new Error("the handover rows moved");
  try {
    return await deps.runInTx(async (tx) => {
      // First: only one row may be current.
      match(await deps.store.supersedeCutover(tx, current.id, current.status))
        .with({ kind: "transitioned" }, () => undefined)
        .with({ kind: "stale" }, () => {
          throw moved;
        })
        .exhaustive();
      const rebuild = await deps.store.insertRebuild(tx, namespaceId);
      if (rebuild === undefined) throw moved;
      const counts = await deps.countWork(tx, await readHandover(tx, deps.store, rebuild));
      return ok({ kind: "recorded" as const, cutoverId: rebuild.id, namespaceId, counts });
    });
  } catch (error) {
    if (error === moved) return "rows_moved";
    throw error;
  }
}
