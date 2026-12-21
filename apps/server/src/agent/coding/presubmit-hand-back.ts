/**
 * The verify run's hand-back of a refused skills-repo tip to a fix pass
 * (design/coding-delegation.md → Skills-repo pre-submit → The fix pass):
 * `teardown-before-fix`, then `transition-pending-fix`, whose transaction
 * records `coding/task/presubmit-refused` owed, the execute run's second
 * trigger. The teardown comes first so it never removes the container the
 * fix pass creates.
 */

import { match, P } from "ts-pattern";
import { buildCodingTaskPresubmitRefusedEvent } from "../../inngest/events.js";
import type { SandboxClient } from "../../sandbox/index.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { AskpassLease } from "./askpass-lease.js";
import type { CodingRun, TaskStoreDeps } from "./coding-run.js";
import { type TaskLeft, taskLeft } from "./task-lifecycle.js";

/**
 * `advanced`: the task is at `pending_fix` with the next pass granted.
 * `failed_by_run`: the task reads `failed` with `presubmit_refused`, which
 * only this run's own memoized `transition-presubmit-failed` writes, from a
 * build that failed every refusal. `settled`: it reads `pushed` or `pr_open`,
 * which only this run's own memoized steps reach, from a build whose
 * pre-submit always proceeded. `left`: another writer moved it.
 */
export type PendingFix =
  { kind: "advanced" } | { kind: "failed_by_run" } | { kind: "settled" } | TaskLeft;

/** What the hand-back's transaction takes: the store, and the owed trigger's recorder. */
export interface HandBackDeps extends TaskStoreDeps {
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/**
 * `transition-pending-fix`: `verifying → pending_fix` at pass `fixPass`, the
 * run's own refusal on the row, with `presubmit-refused` for pass
 * `fixPass + 1` owed in its transaction. The claim pins the count, so the
 * row at `verifying`, or at `pending_fix` with a count other than
 * `fixPass + 1`, is an invariant violation, and the step throws.
 */
export async function transitionPendingFix(
  run: CodingRun,
  deps: HandBackDeps,
  fixPass: number,
): Promise<PendingFix> {
  const transition = await run.stepRun("transition-pending-fix", async () => {
    const written = await deps.runInTx(async (tx) => {
      const moved = await deps.store.transitionTaskPendingFix(tx, run.taskId, {
        runId: run.runId,
        fixPass,
      });
      await match(moved)
        .with({ kind: "transitioned" }, async () => {
          const recorded = await deps.owedEvents.record(tx, [
            buildCodingTaskPresubmitRefusedEvent({ taskId: run.taskId, fixPass: fixPass + 1 }),
          ]);
          const refused = refusedOf(recorded);
          if (refused.length > 0) run.log.error({ refused }, "presubmit-refused refused");
        })
        .with({ kind: "stale" }, { kind: "not_found" }, async () => undefined)
        .exhaustive();
      return moved;
    });
    // After the commit, so the relay finds the owed trigger.
    void deps.relay.wake();
    const violated = ({ status, fixPasses }: { status: string; fixPasses: number }): never => {
      throw new Error(
        `coding task ${run.taskId} at ${status} with ${fixPasses} fix passes, not this run's refusal at pass ${fixPass}`,
      );
    };
    return match(written)
      .with({ kind: "not_found" }, () => {
        throw new Error(`coding task ${run.taskId} vanished before transition-pending-fix`);
      })
      .with({ kind: "stale", status: "verifying" }, violated)
      .with(
        { kind: "stale", status: "pending_fix", fixPasses: P.when((n) => n !== fixPass + 1) },
        violated,
      )
      .with({ kind: "transitioned" }, { kind: "stale" }, (owned) => owned)
      .exhaustive();
  });
  return match(transition)
    .returnType<PendingFix>()
    .with({ kind: "transitioned" }, { kind: "stale", status: "pending_fix" }, () => ({
      kind: "advanced",
    }))
    .with({ kind: "stale", status: "failed", failureReason: "presubmit_refused" }, () => ({
      kind: "failed_by_run",
    }))
    .with({ kind: "stale", status: P.union("pushed", "pr_open") }, () => ({ kind: "settled" }))
    .with({ kind: "stale" }, (stale) => taskLeft(stale))
    .exhaustive();
}

/**
 * The verify run's sandbox and askpass dir. A hand-back reaps both in
 * `teardown-before-fix`, ahead of the transition that owes the fix pass's
 * trigger, since the fix pass's sandbox carries the same task label; the
 * run's `finally` reaps them otherwise. Only that step's returned result moves the reap.
 */
export class VerifySandboxLease {
  readonly #sandbox: Pick<SandboxClient, "deleteByTaskId">;
  readonly #askpass: AskpassLease;
  #tornDown = false;

  constructor(sandbox: Pick<SandboxClient, "deleteByTaskId">, askpass: AskpassLease) {
    this.#sandbox = sandbox;
    this.#askpass = askpass;
  }

  /** `teardown-before-fix`. Inside the step, so no replay releases a path the fix pass has provisioned. */
  async tearDownBeforeFix(run: CodingRun): Promise<void> {
    await run.stepRun("teardown-before-fix", async () => {
      await this.#reap(run);
    });
    this.#tornDown = true;
  }

  /** The `finally`'s sweep and release, unless `teardown-before-fix` has returned. */
  async release(run: CodingRun): Promise<void> {
    if (this.#tornDown) return;
    await this.#reap(run);
  }

  async #reap(run: CodingRun): Promise<void> {
    // Idempotent at the label-index layer, and it reaps what a thrown create
    // left behind.
    await this.#sandbox.deleteByTaskId(run.taskId).catch((err: unknown) => {
      run.log.warn({ err }, "verify: deleteByTaskId failed");
    });
    // After the sweep, which wipes the bind-mount source: the release is
    // idempotent, and removes the host dir when the sweep failed.
    this.#askpass.release();
  }
}
