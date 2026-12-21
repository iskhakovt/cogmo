/**
 * The coding tasks' re-arm (design/coding-delegation.md → Cutover re-arm),
 * over the tasks created before the cutover row, for the statuses whose run
 * is on Temporal:
 *
 * - `queued`: its `coding/task/start`, which starts the plan run and the
 *   progress follow; with no coding sandbox configured, `cutover_abandoned`,
 *   since no run could plan it;
 * - `planning`: `cutover_abandoned`, its `task-failed` owed with it, since
 *   a second plan would bill a full session again;
 * - `awaiting_approval`, unstamped, from a user: `coding-progress` alone, so
 *   the renderer posts the plan's keyboard from the row once the channels
 *   start.
 *
 * Every item uses its normal path's id, so a re-run lands once, and the plan
 * claim makes a repeated start safe. Resolves to the number of tasks
 * re-armed.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { buildCodingTaskFailedEvent, buildCodingTaskStartEvent } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import type { DispatchError, Dispatcher } from "../../temporal/flow/dispatcher.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { CodingStore, CutoverTask } from "../coding/store/index.js";
import type { CutoverBounds } from "./run-cutover.js";

const log = logger.child({ component: "cutover.coding" });

export interface RearmCodingTasksDeps {
  runInTx: Transactor;
  store: Pick<CodingStore, "listTasksForCutover" | "failTaskIfNonTerminal">;
  owedEvents: Pick<OwedEventStore, "record">;
  /** The dispatcher on the Temporal client: the re-arm reaches Temporal alone. */
  dispatcher: Pick<Dispatcher, "emit" | "startRun">;
  /** Whether a coding sandbox is configured, so a plan run can take a queued task. */
  codingSandbox: "configured" | "absent";
}

export async function rearmCodingTasks(
  deps: RearmCodingTasksDeps,
  bounds: CutoverBounds,
): Promise<Result<number, DispatchError>> {
  const tasks = await deps.runInTx((tx) => deps.store.listTasksForCutover(tx, bounds.cutoverAt));
  let rearmed = 0;
  for (const task of tasks) {
    const result = await rearm(deps, task);
    if (result.isErr()) return err(result.error);
    if (result.value) rearmed++;
  }
  return ok(rearmed);
}

/** One task's re-arm; `false` for a status this re-arm leaves alone. */
function rearm(
  deps: RearmCodingTasksDeps,
  task: CutoverTask,
): Promise<Result<boolean, DispatchError>> {
  const start = buildCodingTaskStartEvent({ taskId: task.id });
  return match(task)
    .returnType<Promise<Result<boolean, DispatchError>>>()
    .with({ status: "queued" }, async () =>
      match(deps.codingSandbox)
        .returnType<Promise<Result<boolean, DispatchError>>>()
        .with("configured", async () => (await deps.dispatcher.emit([start])).map(() => true))
        .with("absent", async () => {
          await abandon(deps, task.id);
          return ok(true);
        })
        .exhaustive(),
    )
    .with({ status: "planning" }, async () => {
      await abandon(deps, task.id);
      return ok(true);
    })
    .with({ status: "awaiting_approval", planApprovedAt: null, triggerSource: "user" }, async () =>
      (await deps.dispatcher.startRun("coding-progress", start)).map(() => true),
    )
    .with(
      { status: "awaiting_approval" },
      {
        status: P.union(
          "executing",
          "pending_verify",
          "verifying",
          "pending_fix",
          "pushed",
          "pr_open",
          "failed",
          "cancelled",
        ),
      },
      async () => ok(false),
    )
    .exhaustive();
}

/** `cutover_abandoned`, with `task-failed` owed; a task already terminal keeps its status. */
async function abandon(deps: RearmCodingTasksDeps, taskId: string): Promise<void> {
  const failure = { reason: "cutover_abandoned", detail: "" } as const;
  const refused = await deps.runInTx(async (tx) => {
    const written = await deps.store.failTaskIfNonTerminal(tx, taskId, failure);
    return match(written)
      .with({ kind: "failed" }, async () =>
        refusedOf(
          await deps.owedEvents.record(tx, [
            buildCodingTaskFailedEvent({ taskId, reason: failure.reason }),
          ]),
        ),
      )
      .with({ kind: "already_terminal" }, { kind: "not_found" }, async () => [])
      .exhaustive();
  });
  if (refused.length > 0) log.error({ taskId, refused }, "cutover: task-failed refused");
}
