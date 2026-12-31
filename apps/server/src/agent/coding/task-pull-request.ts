/** Where an ended task's pull request stands on GitHub, for the clean-up of its clone. */

import { err, ok, type Result, ResultAsync } from "neverthrow";
import * as R from "remeda";
import { z } from "zod";
import type { GitHubIdentity } from "../../secrets/github.js";
import {
  type GitHubDeps,
  octokitFor,
  parseRemoteUrl,
  parseResponse,
  RepoSchema,
  readPull,
  requestSignal,
} from "./open-pr.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";

const PullSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  closed_at: z.iso.datetime().nullable(),
  head: z.object({ ref: z.string(), repo: RepoSchema.nullable() }),
  base: z.object({ repo: RepoSchema }),
});
type Pull = z.infer<typeof PullSchema>;

export type TaskPullRequest =
  /** The task never opened one. */
  { kind: "none" } | { kind: "open" } | { kind: "closed"; number: number; closedAt: Date };

/** GitHub couldn't say, or named a pull request that isn't the task's. The cause is for the log. */
export interface PullRequestUnreadable {
  kind: "unreadable";
  cause: unknown;
}

/**
 * The recorded pull request, or for a published task with none recorded, those
 * from its branch: a create whose answer was lost leaves one. Any open one
 * counts as open; of the closed, the last closed.
 */
export async function readTaskPullRequest(
  deps: GitHubDeps,
  identity: GitHubIdentity,
  task: Pick<CodingTaskRow, "prMetadata" | "publishedCommit">,
  repo: Pick<CodingRepoRow, "remoteUrl">,
  branch: string,
  signal: AbortSignal,
): Promise<Result<TaskPullRequest, PullRequestUnreadable>> {
  const { prMetadata } = task;
  if (prMetadata === null && task.publishedCommit === null) return ok({ kind: "none" });
  const remote = parseRemoteUrl(prMetadata?.url ?? repo.remoteUrl);
  if (remote === null) return unreadable("the pull request's repository doesn't parse");
  const octokit = octokitFor(deps, identity);
  const fromBranch = ({ head, base }: Pull) =>
    head.ref === branch && head.repo?.full_name === base.repo.full_name;
  if (prMetadata !== null) {
    const read = await readPull(deps, octokit, remote, prMetadata.number, PullSchema, signal);
    if (read.isErr()) return unreadable(read.error);
    // The branch's repository may be gone, and with it its name; the ref stays.
    return read.value.head.ref === branch
      ? standing([read.value])
      : unreadable("the recorded pull request has another branch");
  }
  const listed = await ResultAsync.fromPromise(
    octokit.pulls
      .list({
        ...{ owner: remote.owner, repo: remote.repo, state: "all", per_page: 100 },
        head: `${remote.owner}:${branch}`,
        request: { signal: requestSignal(deps, signal) },
      })
      .then(({ data }) => parseResponse(z.array(PullSchema), data, "pull request list")),
    (error: unknown) => error,
  );
  return listed.isErr() ? unreadable(listed.error) : standing(listed.value.filter(fromBranch));
}

function standing(pulls: ReadonlyArray<Pull>): Result<TaskPullRequest, PullRequestUnreadable> {
  if (pulls.some(({ state }) => state === "open")) return ok({ kind: "open" });
  const closed = pulls.flatMap(({ number, closed_at }) =>
    closed_at === null ? [] : [{ number, closedAt: new Date(closed_at) }],
  );
  if (closed.length < pulls.length) return unreadable("a closed pull request has no closing time");
  const last = R.firstBy(closed, [({ closedAt }) => closedAt.getTime(), "desc"]);
  return ok(last === undefined ? { kind: "none" } : { kind: "closed", ...last });
}

const unreadable = (cause: unknown) => err({ kind: "unreadable" as const, cause });
