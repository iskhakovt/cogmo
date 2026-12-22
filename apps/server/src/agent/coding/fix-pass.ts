/**
 * What an execute run reads from the row on a skills-repo fix pass, inside
 * the activity that uses it (design/coding-delegation.md → Skills-repo
 * pre-submit → The fix pass): the findings and budget its prompt carries.
 * It is not handed from one activity to another, since the next verify run
 * rewrites the verdict and the findings are text history must not hold.
 */

import type { FixContext } from "./backend.js";
import type { TaskStoreDeps } from "./coding-run.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";
import type { PresubmitVerdict } from "./types.js";

type RefusedVerdict = Extract<PresubmitVerdict, { kind: "refused" }>;

/** The task and the refusal that granted its fix pass, which `chk_coding_tasks_fix_owed` held at `pending_fix`. */
async function loadRefusal(
  deps: TaskStoreDeps,
  taskId: string,
): Promise<{ task: CodingTaskRow; refusal: RefusedVerdict }> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, taskId));
  if (!task) throw new Error(`coding task ${taskId} vanished during its fix pass`);
  const refusal = task.presubmitVerdict;
  if (refusal?.kind !== "refused") {
    throw new Error(`coding task ${taskId} has no refused pre-submit verdict for its fix pass`);
  }
  return { task, refusal };
}

/** The row and the `fix` prompt's context, for the fix session's `execute-cli` body. */
export async function loadFixContext(
  deps: TaskStoreDeps,
  taskId: string,
  repo: CodingRepoRow,
): Promise<{ task: CodingTaskRow; fix: FixContext }> {
  const { task, refusal } = await loadRefusal(deps, taskId);
  const used = (task.resourceUsage?.tokens_input ?? 0) + (task.resourceUsage?.tokens_output ?? 0);
  return {
    task,
    fix: {
      findings: refusal.findings,
      tokenBudgetLeft: Math.max(0, repo.taskTokenBudget - used),
    },
  };
}
