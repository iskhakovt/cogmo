/**
 * Admission for a coding task, from `delegate_coding` or a skill draft:
 * recover the task a retry already inserted, or admit a new one against the
 * repo's concurrency cap.
 * A task left `queued` owes its `coding/task/start`, recorded in the
 * admission's transaction (design/owed-events.md → Rollout).
 */

import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { buildCodingTaskStartEvent } from "../../temporal/events.js";
import {
  type OwedEventRefusal,
  type OwedEventStore,
  refusedOf,
} from "../../temporal/store/index.js";
import type { CodingRepoRow, CodingStore, CodingTaskRow, InsertTaskParams } from "./store/index.js";

/** What an admission that left a task queued refused to owe; empty when the start is owed. */
type Refused = ReadonlyArray<{ eventId: string; reason: OwedEventRefusal }>;

/** Who asks for the task, with the idempotency key a skill draft must bring. */
type AdmitSource =
  | {
      source: { kind: "user"; conversationId: string };
      idempotencyKey: string | undefined;
    }
  | { source: { kind: "skill_draft"; draftId: string }; idempotencyKey: string };

type AdmitOutcome =
  | { kind: "admitted"; task: CodingTaskRow; refused: Refused }
  /** Same idempotency key as a prior attempt, which already inserted the task. */
  | { kind: "recovered"; task: CodingTaskRow; refused: Refused }
  | { kind: "rejected"; active: number };

/**
 * Runs inside the caller's transaction, so the count and the insert share a
 * snapshot. A retry is recognised before the admission count: the row it is
 * recovering counts against the repo's own limit, so with the default
 * `maxConcurrentTasks` of 1 it would reject itself.
 *
 * REPEATABLE READ doesn't predicate-lock, so two concurrent submissions can
 * each see `active < limit` and both insert. At single-user scale that
 * residual is accepted; multi-tenant would want an advisory lock taken before
 * the snapshot, not SERIALIZABLE (see `.agents/rules/store-pattern.md`).
 * `SELECT ... FOR UPDATE` on the repo row would not help: the winner never
 * updates that row, so the loser's count still reads its earlier snapshot.
 */
export async function admitCodingTask(
  tx: Transaction,
  deps: { store: CodingStore; owedEvents: Pick<OwedEventStore, "record"> },
  args: { repo: CodingRepoRow; goal: string } & AdmitSource,
): Promise<AdmitOutcome> {
  const { store } = deps;
  const { repo, idempotencyKey } = args;
  // A task still `queued` has no run: a recovered one may be a prior
  // attempt's whose start never went out, and the owed row's id
  // `task-start-<taskId>` lands its record once.
  const owe = async (task: CodingTaskRow): Promise<Refused> =>
    task.status === "queued"
      ? refusedOf(
          await deps.owedEvents.record(tx, [buildCodingTaskStartEvent({ taskId: task.id })]),
        )
      : [];
  if (idempotencyKey !== undefined) {
    const prior = await store.getTaskByIdempotencyKey(tx, idempotencyKey);
    if (prior) {
      // A scope check, not an expected case: the key embeds a
      // conversation-scoped inbound id or a draft's id, so a cross-repo hit
      // means the key space itself is broken.
      assertSameRepo(prior, repo, idempotencyKey);
      return { kind: "recovered", task: prior, refused: await owe(prior) };
    }
  }
  const active = await store.countActiveTasksForRepo(tx, repo.id);
  if (active >= repo.maxConcurrentTasks) {
    return { kind: "rejected", active };
  }
  const values = {
    repoId: repo.id,
    goal: args.goal,
    ...sourceValues(args.source),
    backend: "claude" as const,
  };
  if (idempotencyKey === undefined) {
    const task = await store.insertTask(tx, values);
    return { kind: "admitted", task, refused: await owe(task) };
  }
  // The conflict arm closes the window the pre-check leaves open: two
  // concurrent retries can both read no row under snapshot isolation, and
  // the loser recovers the winner's row rather than raising a unique
  // violation. It is also the path that can surface a foreign row, since it
  // resolves against a row the pre-check's snapshot could not see.
  const insert = await store.insertOrRecoverTask(tx, { ...values, idempotencyKey });
  assertSameRepo(insert.row, repo, idempotencyKey);
  const refused = await owe(insert.row);
  return insert.kind === "new"
    ? { kind: "admitted", task: insert.row, refused }
    : { kind: "recovered", task: insert.row, refused };
}

/** The columns that say where a task came from. A draft's task has no conversation: the draft posts for it. */
function sourceValues(
  source: AdmitSource["source"],
): Pick<InsertTaskParams, "triggerSource" | "triggerRef" | "conversationId"> {
  return match(source)
    .returnType<Pick<InsertTaskParams, "triggerSource" | "triggerRef" | "conversationId">>()
    .with({ kind: "user" }, ({ conversationId }) => ({ triggerSource: "user", conversationId }))
    .with({ kind: "skill_draft" }, ({ draftId }) => ({
      triggerSource: "skill_draft",
      triggerRef: draftId,
    }))
    .exhaustive();
}

function assertSameRepo(task: CodingTaskRow, repo: CodingRepoRow, idempotencyKey: string): void {
  if (task.repoId !== repo.id) {
    throw new Error(
      `idempotency key ${idempotencyKey} resolves to a task on a different repo ` +
        `(${task.repoId} vs ${repo.id}) — key space collision`,
    );
  }
}
