/**
 * Tell the owner what the clean-up of ended tasks did (design/coding-delegation.md
 * → Clean-up of ended tasks): each clone it removed, each it keeps and why, and
 * each it hasn't managed to check for a week. Sent before it is marked, so a
 * crash between the two sends it twice.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { CodingLeftoverStore, LeftoverNews } from "./store/leftovers.js";
import type { LeftoverFailure, LeftoverKeptReason } from "./types.js";

/** A check that fails this long is reported. */
const FAILING_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** Rows per message; the rest are the next run's. */
const MAX_NEWS = 50;

export interface TellCodingLeftoversDeps {
  runInTx: Transactor;
  leftovers: Pick<CodingLeftoverStore, "listUntold" | "markTold">;
  /** Posts to one of the owner's chats; false when none took it. */
  postToOwner(text: string): Promise<boolean>;
}

/** Returns how many clones the owner was told of. */
export async function tellCodingLeftovers(
  deps: TellCodingLeftoversDeps,
  args: { now: Date },
): Promise<number> {
  const news = await deps.runInTx((tx) =>
    deps.leftovers.listUntold(tx, {
      failingBy: new Date(args.now.getTime() - FAILING_FOR_MS),
      limit: MAX_NEWS,
    }),
  );
  if (news.length === 0) return 0;
  if (!(await deps.postToOwner(leftoversNotice(news)))) {
    logger.warn(
      { taskIds: news.map(({ taskId }) => taskId) },
      "clean-up of ended coding tasks: no chat could be told, trying again the next day",
    );
    return 0;
  }
  await deps.runInTx((tx) => deps.leftovers.markTold(tx, news, args.now));
  return news.length;
}

export function leftoversNotice(news: ReadonlyArray<LeftoverNews>): string {
  const lines = (status: LeftoverNews["status"], title: string) => {
    const those = news.filter((item) => item.status === status);
    return those.length === 0 ? [] : [title, ...those.map(line), ""];
  };
  return [
    "Clean-up of ended coding tasks.",
    "",
    ...lines(
      "kept",
      "Kept, because something in the clone may exist nowhere else. Look and delete it yourself:",
    ),
    ...lines("failing", "Not checked for a week, still trying:"),
    ...lines("removed", "Clone deleted, everything in it was on the remote:"),
    "Each task's home volume, cogmo-task-home-<task id>, stays: it has the session's transcript.",
  ].join("\n");
}

function line(item: LeftoverNews): string {
  const what = `• ${item.repoName}, task ${item.taskId}`;
  return match(item)
    .with({ status: "removed" }, () => what)
    .with(
      { status: "failing" },
      ({ reason, worktreePath }) => `${what}: ${failedBecause(reason)}. ${worktreePath}`,
    )
    .with(
      { status: "kept" },
      ({ reason, worktreePath }) => `${what}: ${keptBecause(reason)}. ${worktreePath}`,
    )
    .exhaustive();
}

function failedBecause(reason: LeftoverFailure): string {
  return match(reason)
    .with("interrupted", () => "the check didn't finish")
    .with("no_identity", () => "the repo's GitHub credentials can't be loaded")
    .with("pull_request_unreadable", () => "GitHub didn't answer for its pull request")
    .with("path", () => "the clone's path can't be read, or isn't in the worktrees directory")
    .with("check_failed", () => "the container or the fetch failed")
    .with("delete_failed", () => "not all of the clone could be deleted")
    .exhaustive();
}

function keptBecause(reason: LeftoverKeptReason): string {
  return match(reason)
    .with("git_state", () => "git data the check can't account for")
    .with("stash", () => "a stash")
    .with("staged", () => "staged changes")
    .with("files", () => "changed or untracked files")
    .with("ignored_files", () => "files git ignores, such as .env")
    .with("tag", () => "a tag the remote lacks")
    .with("commits", () => "commits the remote lacks")
    .exhaustive();
}
