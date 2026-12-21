/**
 * The `checkExecutable` activity: the plan phase's fields an execute run
 * needs, read after its claim and outside its failure path
 * (design/coding-delegation.md → Activities). The row's CHECKs hold
 * `plan_approved_at` set at `executing`; `session_id` and
 * `worktree_assignment` have none, since the plan parks whether or not the
 * backend reported a session id. A fix pass starts a fresh session, so needs
 * no session id. A miss is an invariant violation: the stream is told, and
 * the activity fails non-retryable with the missing field's name alone.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { TaskStoreDeps } from "./coding-run.js";
import type { ExecuteStreamHandle } from "./progress-stream.js";
import type { CodingTaskRow } from "./store/index.js";

const log = logger.child({ component: "coding.check-executable" });

/** What started an execute run: the plan gate clearing, or a pre-submit refusal granting a fix pass. */
export type ExecuteTrigger = "approved" | "fix";

/** The session an execute run runs: the plan's, resumed, or a fix pass's fresh one. */
export type ExecuteSessionKind = "resume" | "fix";

export interface ExecutableInvariant {
  kind: "invariant";
  missing: "plan_approved_at" | "session_id" | "worktree_assignment";
}

export interface CheckExecutableDeps extends TaskStoreDeps {
  executeStream(taskId: string): ExecuteStreamHandle;
}

export async function checkExecutable(
  deps: CheckExecutableDeps,
  args: { taskId: string; trigger: ExecuteTrigger },
): Promise<Result<{ session: ExecuteSessionKind }, ExecutableInvariant>> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  if (!task) throw new Error(`coding task not found: ${args.taskId}`);
  const missing = missingField(task, args.trigger);
  if (missing === null) {
    return ok({
      session: match(args.trigger)
        .returnType<ExecuteSessionKind>()
        .with("approved", () => "resume")
        .with("fix", () => "fix")
        .exhaustive(),
    });
  }
  await deps
    .executeStream(args.taskId)
    .fail(`The task can't execute: its ${missing} is missing.`)
    .catch((streamErr: unknown) => {
      log.warn({ err: streamErr, taskId: args.taskId }, "execute stream fail notification failed");
    });
  return err({ kind: "invariant", missing });
}

function missingField(
  task: CodingTaskRow,
  trigger: ExecuteTrigger,
): ExecutableInvariant["missing"] | null {
  if (task.planApprovedAt === null) return "plan_approved_at";
  const needsSession = match(trigger)
    .with("approved", () => true)
    .with("fix", () => false)
    .exhaustive();
  if (needsSession && task.sessionId === null) return "session_id";
  if (task.worktreeAssignment === null) return "worktree_assignment";
  return null;
}
