import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { type CloseError, closeTaskPr } from "../../agent/coding/close-task-pr.js";
import { draftTipRef } from "../../agent/coding/fetch-task-tip.js";
import type { GitHubDeps } from "../../agent/coding/open-pr.js";
import type { RepoIdentityDeps } from "../../agent/coding/repo-identity.js";
import type { CodingStore } from "../../agent/coding/store/index.js";
import { logger } from "../../logger.js";
import { deleteRef } from "../git-ops.js";
import type { SkillDraftStore } from "../store/drafts.js";

const log = logger.child({ component: "skills.draft" });

export interface FinishDraftDeps extends Omit<RepoIdentityDeps, "store">, GitHubDeps {
  draftStore: Pick<SkillDraftStore, "getDraft">;
  codingStore: CodingStore;
  /** The bare skills repo the draft's commits are kept in. */
  skillsRepoPath: string;
}

/** GitHub did not answer for a PR; a repeat closes what is still open. */
export type FinishDraftError = { kind: "unreachable" };

/**
 * Clear up after a draft that ended: close the pull request of each of its
 * tasks but the one that went live, whose commit reaches the remote's `main`,
 * and delete the refs that kept their commits. A PR that can't be closed for
 * another reason than an unreachable GitHub is logged and stays open.
 */
export async function finishDraft(
  deps: FinishDraftDeps,
  draftId: string,
  signal: AbortSignal,
): Promise<Result<void, FinishDraftError>> {
  const { draft, taskIds } = await deps.runInTx(async (tx) => ({
    draft: await deps.draftStore.getDraft(tx, draftId),
    taskIds: await deps.codingStore.listDraftTaskIds(tx, draftId),
  }));
  const deployed = draft?.state.status === "live" ? draft.state.taskId : null;
  let unreachable = false;
  for (const taskId of taskIds) {
    if (taskId !== deployed) {
      const closed = await closeTaskPr({ ...deps, store: deps.codingStore }, { taskId }, signal);
      if (closed.isErr() && isTransient(closed.error, { draftId, taskId })) unreachable = true;
    }
    signal.throwIfAborted();
    await deleteRef(deps.skillsRepoPath, draftTipRef(taskId));
  }
  if (unreachable) return err({ kind: "unreachable" });
  log.info({ draftId, tasks: taskIds.length }, "skill draft cleared up");
  return ok(undefined);
}

function isTransient(error: CloseError, of: { draftId: string; taskId: string }): boolean {
  return match(error)
    .with({ kind: "unreachable" }, () => true)
    .with(
      { kind: "task_running" },
      { kind: "not_found" },
      { kind: "credentials_unavailable" },
      { kind: "auth_failed" },
      ({ kind }) => {
        log.warn({ ...of, kind }, "a finished draft's PR stays open");
        return false;
      },
    )
    .exhaustive();
}
