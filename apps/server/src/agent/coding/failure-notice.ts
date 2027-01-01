/**
 * A failed coding task's one notice (design/coding-delegation.md → Skills-repo
 * pre-submit → Announcing), whether a chat is sent it or only the agent is told.
 */

import { originFrom } from "../memory-tags.js";
import type { NoticeAbout, NoticeIdentity } from "../store/index.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";
import { describeTaskFailure } from "./task-failure.js";
import type { CodingTaskFailureReason } from "./types.js";

export interface CodingFailureNotice {
  identity: NoticeIdentity;
  text: string;
  /** The pushed branch, or null when nothing was pushed. */
  branch: string | null;
  /** Null for a task whose profile isn't recorded: nothing says which agent may be told. */
  about: NoticeAbout | null;
}

export function codingFailureNotice(
  task: CodingTaskRow,
  repo: Pick<CodingRepoRow, "name">,
  reason: CodingTaskFailureReason,
): CodingFailureNotice {
  // A suite that never passed published nothing. A row pushed by a release
  // without `published_commit` holds the verdict its pre-submit then wrote.
  const pushed = task.publishedCommit !== null || task.presubmitVerdict !== null;
  const branch = pushed ? (task.worktreeAssignment?.branch ?? null) : null;
  const failure = describeTaskFailure({ reason, detail: task.failureDetail ?? "" });
  return {
    identity: { kind: "coding_failure", key: `coding-failure:${task.id}` },
    text: branch === null ? failure : `${failure}\nBranch: ${branch}`,
    branch,
    about:
      task.profileId === null
        ? null
        : {
            subject: `${repo.name}, task ${task.id}`,
            profileId: task.profileId,
            origin: originFrom(task.origin),
          },
  };
}
