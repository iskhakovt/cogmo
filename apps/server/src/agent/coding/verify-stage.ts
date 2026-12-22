/**
 * The verify run's suite (design/coding-delegation.md → Activities):
 * `readVerifyTimeout`, which sizes `runVerify`'s timeout and is passed to it,
 * and `runVerify`, the repo's verify command in the run's container under the
 * task watch.
 * One transaction records the verdict: the masked output on the row, which
 * the PR body reads, `coding/task/verify-complete` owed on either verdict,
 * and on a failing one the task's failure with `coding/task/failed`. Only the
 * verdict's outcome leaves the activity.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import type { SandboxClient, SandboxSessionState } from "../../sandbox/index.js";
import {
  buildCodingTaskFailedEvent,
  buildCodingTaskVerifyCompleteEvent,
} from "../../temporal/events.js";
import { refusedOf } from "../../temporal/store/index.js";
import { loadTaskAndRepo, type TaskStoreDeps } from "./coding-run.js";
import {
  exitOfFailure,
  exitOfLeft,
  failedExit,
  type OwnedWriteDeps,
  type RunOwner,
} from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import { maskTaskFailure } from "./task-failure.js";
import { CONTAINER_NOT_LIVE, liveRunContainer } from "./task-sandbox.js";
import { watchedWork } from "./task-watch.js";
import type { TaskFailure } from "./types.js";
import { runVerifyStreaming, type VerifyResult } from "./verify.js";

const log = logger.child({ component: "coding.verify-stage" });

/** The `readVerifyTimeout` activity: the repo's suite cap, in seconds. */
export async function readVerifyTimeout(
  deps: TaskStoreDeps,
  args: { taskId: string },
): Promise<number> {
  const { repo } = await loadTaskAndRepo(deps, args.taskId);
  return repo.verifyTimeoutSeconds;
}

export interface RunVerifyDeps extends OwnedWriteDeps {
  sandbox: Pick<SandboxClient, "tryResumeByTaskId">;
}

export interface RunVerifyArgs extends RunOwner {
  /** The container the run created. */
  state: SandboxSessionState;
  /** The run's pass, from its trigger: the verdict event's id carries it. */
  fixPass: number;
  /** The suite's cap, as `readVerifyTimeout` read it to size this activity. */
  timeoutSeconds: number;
}

type Suite = { kind: "verdict"; verdict: VerifyResult } | { kind: "not_live" };

export async function runVerify(
  deps: RunVerifyDeps,
  args: RunVerifyArgs,
  bounds: { cancellation: AbortSignal; intervalMs: number },
): Promise<Result<"passed", RunExit>> {
  const { repo } = await loadTaskAndRepo(deps, args.taskId);
  const watched = await watchedWork(
    deps,
    { ...args, live: ["verifying"] },
    bounds,
    async (signal): Promise<Suite> => {
      const container = await liveRunContainer(deps.sandbox, args.taskId, args.state);
      if (container === null) return { kind: "not_live" };
      const verified = await runVerifyStreaming({
        container,
        verifyCommand: repo.verifyCommand,
        timeoutSeconds: args.timeoutSeconds,
        signal,
      });
      if (verified.isErr()) {
        // `watchedWork` returns the watch's exit or throws Temporal's
        // cancellation for any abort; an abort with neither is a bug.
        throw new Error("verify suite aborted with no abort signalled");
      }
      return { kind: "verdict", verdict: verified.value };
    },
  );
  if (watched.isErr()) return err(watched.error);
  return match(watched.value)
    .returnType<Promise<Result<"passed", RunExit>>>()
    .with({ kind: "not_live" }, () => failedExit(deps, args, CONTAINER_NOT_LIVE))
    .with({ kind: "verdict" }, ({ verdict }) => recordVerdict(deps, args, verdict))
    .exhaustive();
}

/** A non-zero verdict: the suite failed, or its cap killed it. */
function verifyFailure(verdict: VerifyResult): TaskFailure {
  return {
    reason: verdict.timedOut ? "verify_timed_out" : "verify_failed",
    detail: `exit ${verdict.exitCode}\n\n${verdict.output}`,
  };
}

/** The verdict's one transaction, under the run's token. */
async function recordVerdict(
  deps: OwnedWriteDeps,
  args: RunVerifyArgs,
  verdict: VerifyResult,
): Promise<Result<"passed", RunExit>> {
  const failure = verdict.ok ? null : maskTaskFailure(verifyFailure(verdict));
  type Recorded = { result: Result<"passed", RunExit>; refused: ReadonlyArray<unknown> };
  const { result, refused } = await deps.runInTx(async (tx) => {
    const written = await deps.store.setOwnedTaskFields(tx, args.taskId, args.token, {
      verifyOutput: verdict.output,
    });
    return match(written)
      .returnType<Promise<Recorded>>()
      .with({ kind: P.union("left", "not_found") }, async (left) => ({
        result: err(exitOfLeft(left)),
        refused: [],
      }))
      .with({ kind: "written" }, async () => {
        const complete = buildCodingTaskVerifyCompleteEvent(
          {
            taskId: args.taskId,
            ok: verdict.ok,
            exitCode: verdict.exitCode,
            durationMs: verdict.durationMs,
          },
          args.fixPass,
        );
        if (failure === null) {
          const recorded = await deps.owedEvents.record(tx, [complete]);
          return { result: ok("passed"), refused: refusedOf(recorded) };
        }
        const failed = await deps.store.failTaskIfOwned(tx, args.taskId, args.token, failure);
        const owed = match(failed)
          .with({ kind: "failed" }, () => [
            complete,
            buildCodingTaskFailedEvent({ taskId: args.taskId, reason: failure.reason }),
          ])
          .with({ kind: P.union("ours", "left", "not_found") }, () => [complete])
          .exhaustive();
        const recorded = await deps.owedEvents.record(tx, owed);
        return { result: err(exitOfFailure(failed, failure)), refused: refusedOf(recorded) };
      })
      .exhaustive();
  });
  if (refused.length > 0) log.error({ taskId: args.taskId, refused }, "verify events refused");
  void deps.relay.wake();
  return result;
}
