/**
 * What an execute run reads from the row on a fix pass, inside the activity
 * that uses it (design/coding-delegation.md → Tests without credentials →
 * State machine): what failed, and the budget its prompt carries. It is not
 * handed from one activity to another, since the next verify run rewrites it
 * and it is text history must not hold.
 */

import type { FixCause, FixContext } from "./backend.js";
import type { TaskStoreDeps } from "./coding-run.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";

/** The failure of the pass before the row's, one of which `chk_coding_tasks_fix_owed` held at `pending_fix`. */
function fixCause(task: CodingTaskRow): FixCause {
  const granting = task.presubmitFixPasses - 1;
  const { verifyFindings, presubmitVerdict } = task;
  if (verifyFindings?.fixPass === granting) {
    return { kind: verifyFindings.reason, output: verifyFindings.output };
  }
  if (presubmitVerdict?.kind === "refused" && presubmitVerdict.fixPass === granting) {
    return { kind: "refused", findings: presubmitVerdict.findings };
  }
  throw new Error(`coding task ${task.id} records nothing for fix pass ${granting + 1} to fix`);
}

/** The row and the `fix` prompt's context, for the fix session. */
export async function loadFixContext(
  deps: TaskStoreDeps,
  taskId: string,
  repo: CodingRepoRow,
): Promise<{ task: CodingTaskRow; fix: FixContext }> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, taskId));
  if (!task) throw new Error(`coding task ${taskId} vanished during its fix pass`);
  const used = (task.resourceUsage?.tokens_input ?? 0) + (task.resourceUsage?.tokens_output ?? 0);
  return {
    task,
    fix: {
      cause: fixCause(task),
      tokenBudgetLeft: Math.max(0, repo.taskTokenBudget - used),
    },
  };
}
