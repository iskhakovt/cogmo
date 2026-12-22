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

/** Temporal can't be reached, or has no such namespace: the boot check's account. */
export interface TemporalUnusable {
  kind: "temporal_unusable";
  reason: string;
}

/** The server described the namespace, and can't count what it holds. */
export interface NamespaceUnreadable {
  kind: "namespace_unreadable";
  reason: string;
}

/** The namespace the command is connected to. */
export interface RebuildNamespace {
  /** The id the server minted when the namespace was registered. */
  id: string;
  /** The workflows, closed ones included, and the Schedules it holds. */
  contents(): Promise<Result<{ workflows: number; schedules: number }, NamespaceUnreadable>>;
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
  /** Connects behind the boot's Temporal check, and closes after `use`. */
  withNamespace<T>(
    use: (namespace: RebuildNamespace) => Promise<T>,
  ): Promise<Result<T, TemporalUnusable>>;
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
  | { kind: "namespace_not_empty"; namespaceId: string; workflows: number; schedules: number }
  | NamespaceUnreadable
  | TemporalUnusable;

export async function recordRebuild(
  deps: RecordRebuildDeps,
): Promise<Result<RebuildOutcome, RebuildRefusal>> {
  return deps.bootstrapLock(async () => {
    const connected = await deps.withNamespace((namespace) => answer(deps, namespace));
    return connected.andThen((decided) => decided);
  });
}

type Answer = Result<RebuildOutcome, RebuildRefusal>;

/** What one decision came to: an answer, or rows that moved under it. */
type Decision = { kind: "answered"; answer: Answer } | { kind: "rows_moved" };

const answered = (answer: Answer): Decision => ({ kind: "answered", answer });

/**
 * Decide until the rows hold still. They move only under a lost lock, whose
 * next holder may be a `serve`, so each decision looks for one first.
 */
async function answer(deps: RecordRebuildDeps, namespace: RebuildNamespace): Promise<Answer> {
  if ((await deps.countServeConnections()) > 0) return err({ kind: "serve_running" });
  return match(await decide(deps, namespace))
    .returnType<Answer | Promise<Answer>>()
    .with({ kind: "answered" }, (decision) => decision.answer)
    .with({ kind: "rows_moved" }, () => answer(deps, namespace))
    .exhaustive();
}

/** One read of the rows and the write they allow. */
async function decide(deps: RecordRebuildDeps, namespace: RebuildNamespace): Promise<Decision> {
  const { id: namespaceId } = namespace;
  const { current, earlier } = await deps.runInTx(async (tx) => ({
    current: await deps.store.findCurrentCutover(tx),
    earlier: await deps.store.findCutoverTo(tx, namespaceId),
  }));
  return match(handoverStanding(current, namespaceId))
    .returnType<Promise<Decision>>()
    .with({ at: "none" }, async () => answered(err({ kind: "never_handed_over" })))
    .with({ at: "rearming" }, async () => answered(ok({ kind: "already_recorded", namespaceId })))
    .with({ at: "done" }, async () => answered(err({ kind: "namespace_in_force", namespaceId })))
    .with({ at: "elsewhere" }, async ({ cutover }) => {
      if (earlier !== undefined) {
        return answered(err({ kind: "namespace_superseded", namespaceId }));
      }
      const contents = await namespace.contents();
      if (contents.isErr()) return answered(err(contents.error));
      const { workflows, schedules } = contents.value;
      if (workflows > 0 || schedules > 0) {
        return answered(err({ kind: "namespace_not_empty", namespaceId, workflows, schedules }));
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
): Promise<Decision> {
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
      return answered(ok({ kind: "recorded", cutoverId: rebuild.id, namespaceId, counts }));
    });
  } catch (error) {
    if (error === moved) return { kind: "rows_moved" };
    throw error;
  }
}
