import { match, P } from "ts-pattern";
import { splitFindings } from "../../agent/coding/presubmit-findings.js";
import type { CodingStore, CodingTaskRow } from "../../agent/coding/store/index.js";
import type { CodingTaskFailureReason } from "../../agent/coding/types.js";
import type { Transactor } from "../../db/index.js";
import type {
  SkillDraftBlockedReason,
  SkillDraftStore,
  SkillDraftTarget,
} from "../store/drafts.js";

export interface SettleDraftTaskDeps {
  runInTx: Transactor;
  draftStore: Pick<SkillDraftStore, "getDraft" | "transitionDraft">;
  codingStore: Pick<CodingStore, "getTask">;
}

export type SettleDraftTaskOutcome = "running" | "moved" | "stale";

/**
 * Follow the draft's coding task: an open PR goes on to register, and a task
 * that failed or was cancelled stops the draft, whose Retry is another task.
 */
export async function settleDraftTask(
  { runInTx, draftStore, codingStore }: SettleDraftTaskDeps,
  draftId: string,
): Promise<SettleDraftTaskOutcome> {
  return runInTx(async (tx) => {
    const draft = await draftStore.getDraft(tx, draftId);
    if (draft?.state.status !== "authoring" || draft.state.taskId === null) return "stale";
    const { taskId, findings } = draft.state;
    const task = await codingStore.getTask(tx, taskId);
    if (task === undefined) throw new Error(`draft ${draftId}'s task ${taskId} has no row`);
    const target = after(task, findings);
    if (target === null) return "running";
    const moved = await draftStore.transitionDraft(tx, draft, target);
    return moved.kind === "transitioned" ? "moved" : "stale";
  });
}

/** Where the draft goes from its task; null while the task runs. */
function after(task: CodingTaskRow, told: string[]): SkillDraftTarget | null {
  const stopped = (
    blockedReason: SkillDraftBlockedReason,
    findings: string[],
  ): SkillDraftTarget => ({
    state: {
      status: "blocked",
      taskId: task.id,
      retry: { status: "authoring", taskId: null, findings },
      cardPostedAt: null,
    },
    blockedReason,
  });
  return match(task.status)
    .returnType<SkillDraftTarget | null>()
    .with("pr_open", () => ({ state: { status: "registering", taskId: task.id } }))
    .with("cancelled", () => stopped("task_cancelled", told))
    .with("failed", () => {
      const { failureReason, failureDetail } = task;
      const reason = failureReason === null ? "task_failed" : stopReason(failureReason);
      // The detail is the check's own output, masked and bounded on the row.
      if (reason !== "checks_refused" || failureDetail === null) return stopped(reason, told);
      const findings =
        failureReason === "presubmit_refused" ? splitFindings(failureDetail) : [failureDetail];
      return stopped(reason, findings);
    })
    .with(
      "queued",
      "planning",
      "awaiting_approval",
      "executing",
      "pending_verify",
      "verifying",
      "pending_fix",
      "pushed",
      () => null,
    )
    .exhaustive();
}

function stopReason(
  reason: CodingTaskFailureReason,
): Extract<SkillDraftBlockedReason, "checks_refused" | "main_moved" | "task_failed"> {
  return match(reason)
    .with(
      P.union("verify_failed", "verify_timed_out", "install_failed", "presubmit_refused"),
      () => "checks_refused" as const,
    )
    .with("presubmit_stale_base", () => "main_moved" as const)
    .with(
      P.union(
        "cli_exit_error",
        "usage_limited",
        "no_plan_produced",
        "claude_auth_failed",
        "push_failed",
        "branch_conflict",
        "auth_failed",
        "stage_failed",
        "install_unavailable",
        "pr_auth_failed",
        "pr_validation_failed",
        "pr_open_failed",
        "credentials_unavailable",
        "run_terminated",
        "cutover_abandoned",
        "sandbox_not_released",
        "start_emit_failed",
        "unexpected_error",
        "user_cancelled",
        "user_requested_revisions",
        "unknown",
      ),
      () => "task_failed" as const,
    )
    .exhaustive();
}
