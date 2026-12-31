/**
 * The verify run's suite (design/coding-delegation.md → Activities):
 * `readVerifyTimeout`, which sizes `runVerify`'s timeout and is passed to it,
 * and `runVerify`, the repo's verify command in the run's container under the
 * task watch.
 * One transaction records the verdict: the masked output on the row, which
 * the PR body reads, and on a failing one the findings its fix pass reads or,
 * with no pass left, the task's failure with `coding/task/failed` owed. Only
 * the verdict's outcome leaves the activity.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import type { SandboxClient, SandboxSessionState } from "../../sandbox/index.js";
import { buildCodingTaskFailedEvent } from "../../temporal/events.js";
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
import { CONTAINER_NOT_LIVE, liveRunContainer } from "./task-sandbox.js";
import { watchedWork } from "./task-watch.js";
import { PRESUBMIT_FIX_PASSES, type VerifyFindings } from "./types.js";
import { runVerifyStreaming, type VerifyResult } from "./verify.js";
import { hasCheck } from "./verify-command.js";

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
  /** The suite's cap, as `readVerifyTimeout` read it to size this activity. */
  timeoutSeconds: number;
  /**
   * The run's pass, from its trigger. Absent from a run opened before a failed
   * suite was handed back, whose history has no hand-back: the task fails.
   */
  fixPass?: number;
}

/** What a suite that ran decides: go on, or hand the task back for a fix pass. */
export type VerifyDecision = "passed" | "hand_back";

/** The suite's result; `checked` is whether the command it ran checks anything. */
type Verdict = VerifyResult & { checked: boolean };

type Suite = { kind: "verdict"; verdict: Verdict } | { kind: "not_live" };

export async function runVerify(
  deps: RunVerifyDeps,
  args: RunVerifyArgs,
  bounds: { cancellation: AbortSignal; intervalMs: number },
): Promise<Result<VerifyDecision, RunExit>> {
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
        command: repo.verifyCommand,
        timeoutSeconds: args.timeoutSeconds,
        signal,
      });
      if (verified.isErr()) {
        // `watchedWork` returns the watch's exit or throws Temporal's
        // cancellation for any abort; an abort with neither is a bug.
        throw new Error("verify suite aborted with no abort signalled");
      }
      return {
        kind: "verdict",
        verdict: { ...verified.value, checked: hasCheck(repo.verifyCommand) },
      };
    },
  );
  if (watched.isErr()) return err(watched.error);
  return match(watched.value)
    .returnType<Promise<Result<VerifyDecision, RunExit>>>()
    .with({ kind: "not_live" }, () => failedExit(deps, args, CONTAINER_NOT_LIVE))
    .with({ kind: "verdict" }, ({ verdict }) => recordVerdict(deps, args, verdict))
    .exhaustive();
}

/** A non-zero verdict: the suite failed, or its cap killed it. */
function verifyFailure(verdict: VerifyResult): {
  reason: VerifyFindings["reason"];
  detail: string;
} {
  return {
    reason: verdict.timedOut ? "verify_timed_out" : "verify_failed",
    detail: `exit ${verdict.exitCode}\n\n${verdict.output}`,
  };
}

/** The verdict's one transaction, under the run's token. */
async function recordVerdict(
  deps: OwnedWriteDeps,
  args: RunVerifyArgs,
  verdict: Verdict,
): Promise<Result<VerifyDecision, RunExit>> {
  const failure = verdict.ok ? null : verifyFailure(verdict);
  const { fixPass } = args;
  const findings: VerifyFindings | null =
    failure !== null && fixPass !== undefined && fixPass < PRESUBMIT_FIX_PASSES
      ? { runId: args.token, fixPass, reason: failure.reason, output: failure.detail }
      : null;
  type Recorded = { result: Result<VerifyDecision, RunExit>; refused: ReadonlyArray<unknown> };
  const { result, refused } = await deps.runInTx(async (tx) => {
    const written = await deps.store.setOwnedTaskFields(tx, args.taskId, args.token, {
      verifyOutput: verdict.ok && !verdict.checked ? null : verdict.output,
      ...(findings !== null && { verifyFindings: findings }),
    });
    return match(written)
      .returnType<Promise<Recorded>>()
      .with({ kind: P.union("left", "not_found") }, async (left) => ({
        result: err(exitOfLeft(left)),
        refused: [],
      }))
      .with({ kind: "written" }, async () => {
        if (failure === null) return { result: ok("passed"), refused: [] };
        if (findings !== null) return { result: ok("hand_back"), refused: [] };
        const failed = await deps.store.failTaskIfOwned(tx, args.taskId, args.token, failure);
        const owed = match(failed)
          .with({ kind: "failed" }, () => [
            buildCodingTaskFailedEvent({ taskId: args.taskId, reason: failure.reason }),
          ])
          .with({ kind: P.union("ours", "left", "not_found") }, () => [])
          .exhaustive();
        const recorded = await deps.owedEvents.record(tx, owed);
        return { result: err(exitOfFailure(failed, failure)), refused: refusedOf(recorded) };
      })
      .exhaustive();
  });
  if (refused.length > 0) log.error({ taskId: args.taskId, refused }, "task failure event refused");
  if (result.isErr()) void deps.relay.wake();
  return result;
}
