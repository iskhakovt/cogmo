/**
 * The `recordRunFailure` activity: the failure the workflow's catch records
 * for a cause no activity recorded at source (design/coding-delegation.md →
 * Failure exits and cleanup). The detail is fixed text naming the activity,
 * never an error's message.
 */

import { match } from "ts-pattern";
import {
  exitOfFailure,
  failOwnedTask,
  type OwnedWriteDeps,
  type RunOwner,
} from "./fail-owned-task.js";
import type { RunExit, RunFailureCause } from "./run-exit.js";
import type { TaskFailure } from "./types.js";

export interface RecordRunFailureArgs extends RunOwner {
  cause: RunFailureCause;
}

export async function recordRunFailure(
  deps: OwnedWriteDeps,
  args: RecordRunFailureArgs,
): Promise<RunExit> {
  const failure = failureOf(args.cause);
  return exitOfFailure(await failOwnedTask(deps, args, failure), failure);
}

function failureOf(cause: RunFailureCause): TaskFailure {
  return match(cause)
    .returnType<TaskFailure>()
    .with({ kind: "lost" }, ({ activity }) => ({
      reason: "run_terminated",
      detail: `${activity} was lost before it reported`,
    }))
    .with({ kind: "failed" }, ({ activity, type }) => ({
      reason: "unexpected_error",
      detail: `${activity} failed: ${type}`,
    }))
    .with({ kind: "cancelled" }, () => ({
      reason: "run_terminated",
      detail: "the run was cancelled",
    }))
    .exhaustive();
}
