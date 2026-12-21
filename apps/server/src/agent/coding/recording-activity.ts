/**
 * A coding run's forward activity (design/coding-delegation.md → Activities
 * → A bug is recorded too): the use case's `Result<T, RunExit>` under
 * `resultActivity`, both exits outcomes. A throw out of the use case is a bug
 * the run can't recover from, so it is recorded at source: the task fails
 * `unexpected_error` with the throw's masked text through `failOwnedTask`, the
 * original is logged, and the activity throws a non-retryable
 * `recorded_at_source` failure carrying the exit, for the workflow's catch.
 * Only ids and kinds reach history.
 */

import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { isAbortError } from "@temporalio/common/lib/type-helpers";
import type { Result } from "neverthrow";
import { logger } from "../../logger.js";
import { type ActivityOutcome, resultActivity } from "../../temporal/activity.js";
import { describeError } from "../../util/describe-error.js";
import {
  exitOfFailure,
  failOwnedTask,
  type OwnedWriteDeps,
  type RunOwner,
} from "./fail-owned-task.js";
import { RECORDED_AT_SOURCE, RUN_EXIT_DISPOSITIONS, type RunExit } from "./run-exit.js";

const log = logger.child({ component: "coding.recording-activity" });

export interface RecordingDeps extends OwnedWriteDeps {
  /** The running activity's cancellation signal (`Context.current().cancellationSignal`). */
  cancellationSignal: () => AbortSignal;
}

export function recordingActivity<A extends RunOwner, T>(
  name: string,
  deps: RecordingDeps,
  useCase: (args: A) => Promise<Result<T, RunExit>>,
): (args: A) => Promise<ActivityOutcome<T, RunExit>> {
  return resultActivity(async (args: A) => {
    try {
      return await useCase(args);
    } catch (thrown) {
      // The cancellation the worker reports, which the scrub interceptor passes on.
      const cancellation = thrown instanceof CancelledFailure || isAbortError(thrown);
      if (cancellation && deps.cancellationSignal().aborted) throw thrown;
      log.error({ err: thrown, taskId: args.taskId, activity: name }, "coding activity threw");
      const exit = await recordThrow(deps, args, thrown).catch((writeErr: unknown) => {
        log.error(
          { err: writeErr, taskId: args.taskId, activity: name },
          "recording the throw failed",
        );
        throw new Error(`${name} failed`);
      });
      throw ApplicationFailure.create({
        type: RECORDED_AT_SOURCE,
        message: RECORDED_AT_SOURCE,
        nonRetryable: true,
        details: [{ kind: RECORDED_AT_SOURCE, exit }],
      });
    }
  }, RUN_EXIT_DISPOSITIONS);
}

async function recordThrow(
  deps: OwnedWriteDeps,
  owner: RunOwner,
  thrown: unknown,
): Promise<RunExit> {
  const failure = { reason: "unexpected_error", detail: describeError(thrown) } as const;
  return exitOfFailure(await failOwnedTask(deps, owner, failure), failure);
}
