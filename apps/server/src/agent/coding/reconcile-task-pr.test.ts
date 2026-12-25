import { RequestError } from "@octokit/request-error";
import type { Octokit } from "@octokit/rest";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import {
  identitySecrets,
  insertCodingTaskAt,
  makeDraftTask,
  PARKED_PR_METADATA,
} from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { GITHUB_REQUEST_TIMEOUT_MS } from "./github-budgets.js";
import { reconcileTaskPr } from "./reconcile-task-pr.js";
import { DrizzleCodingStore } from "./store/index.js";

/** An attempt whose activity is live: its cancellation never fires. */
const LIVE = new AbortController().signal;
const SHA = "b".repeat(40);
const MOVED = "d".repeat(40);
const BRANCH = "cogmo/t";
const ASSIGNMENT = { type: "host-path", branch: BRANCH, worktreePath: "/worktrees/t" } as const;

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCodingStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const row = async (taskId: string) =>
  expectDefined(await tx((trx) => store.getTask(trx, taskId)), "the task");

/** GitHub holding PR `number` from `branch` at `sha`, open until it is closed. */
function github(pr: { branch: string; sha: string; number: number } | null) {
  let state = "open";
  const pull = () => {
    const { branch, sha, number } = expectDefined(pr, "the PR");
    const repo = { full_name: "example/fixture" };
    return {
      number,
      html_url: `https://github.com/example/fixture/pull/${number}`,
      created_at: "2026-12-21T10:00:00Z",
      state,
      merged: false,
      head: { ref: branch, sha, repo },
      base: { ref: "main", repo },
    };
  };
  const list = vi.fn(
    async (): Promise<unknown> => ({
      data: pr === null || state === "closed" ? [] : [pull()],
    }),
  );
  const get = vi.fn(async (): Promise<unknown> => ({ data: pull() }));
  const update = vi.fn(async (): Promise<unknown> => {
    state = "closed";
    return { data: pull() };
  });
  // A partial client: the PR calls the use case makes.
  const octokit = { pulls: { list, get, update } } as unknown as Octokit;
  return {
    list,
    get,
    update,
    deps: {
      runInTx: tx,
      store,
      secretsStore: identitySecrets(),
      octokitFactory: () => octokit,
      githubRequestTimeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
    },
  };
}

function requestError(status: number): RequestError {
  return new RequestError("refused", status, {
    request: { method: "PATCH", url: "https://api.github.com/repos/o/r/pulls/4", headers: {} },
  });
}

describe("reconcileTaskPr", () => {
  it("attaches an open PR from the branch to a failed task, whatever its head, and leaves it open", async () => {
    const taskId = await insertCodingTaskAt(tx, store, "failed", ASSIGNMENT);
    const gh = github({ branch: BRANCH, sha: MOVED, number: 4 });

    expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(ok({ prNumber: 4 }));

    const task = await row(taskId);
    expect(task.status).toBe("failed");
    expect(task.prMetadata).toMatchObject({ number: 4, branchSha: MOVED });
    expect(gh.update).not.toHaveBeenCalled();
  });

  it("keeps a PR the task already holds, looking nothing up", async () => {
    const taskId = await insertCodingTaskAt(tx, store, "failed", ASSIGNMENT);
    await tx((trx) => store.attachTaskPr(trx, taskId, PARKED_PR_METADATA));
    const gh = github(null);

    expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(
      ok({ prNumber: PARKED_PR_METADATA.number }),
    );
    expect(gh.list).not.toHaveBeenCalled();
  });

  it("leaves a task that has not ended, and logs a failed lookup as no PR", async () => {
    const live = await insertCodingTaskAt(tx, store, "pushed", ASSIGNMENT);
    const ended = await insertCodingTaskAt(tx, store, "cancelled", ASSIGNMENT);
    const gh = github(null);
    gh.list.mockRejectedValue(new Error("503"));

    expect(await reconcileTaskPr(gh.deps, { taskId: live }, LIVE)).toEqual(ok({ prNumber: null }));
    expect(await reconcileTaskPr(gh.deps, { taskId: ended }, LIVE)).toEqual(ok({ prNumber: null }));
    expect(gh.list).toHaveBeenCalledTimes(1);
  });

  describe("for a skill draft's task", () => {
    it.each(["failed", "cancelled"] as const)(
      "attaches and closes the PR of a %s task",
      async (status) => {
        const taskId = await insertCodingTaskAt(tx, store, status, ASSIGNMENT);
        const branch = await makeDraftTask(tx, taskId, SHA);
        const gh = github({ branch, sha: SHA, number: 4 });

        expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(ok({ prNumber: 4 }));

        expect((await row(taskId)).prMetadata).toMatchObject({ number: 4, branchSha: SHA });
        expect(gh.update).toHaveBeenCalledTimes(1);
      },
    );

    it("leaves the PR of a pr_open task to its draft", async () => {
      const taskId = await insertCodingTaskAt(tx, store, "pr_open", ASSIGNMENT);
      const branch = await makeDraftTask(tx, taskId, SHA);
      const gh = github({ branch, sha: SHA, number: 4 });

      expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(ok({ prNumber: null }));
      expect(gh.update).not.toHaveBeenCalled();
    });

    it("neither attaches nor closes a PR whose branch somebody moved", async () => {
      const taskId = await insertCodingTaskAt(tx, store, "cancelled", ASSIGNMENT);
      const branch = await makeDraftTask(tx, taskId, SHA);
      const gh = github({ branch, sha: MOVED, number: 4 });

      expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(ok({ prNumber: null }));

      expect((await row(taskId)).prMetadata).toBeNull();
      expect(gh.update).not.toHaveBeenCalled();
    });

    it("looks nothing up for a task that published nothing", async () => {
      const taskId = await insertCodingTaskAt(tx, store, "failed", ASSIGNMENT);
      const branch = await makeDraftTask(tx, taskId, null);
      const gh = github({ branch, sha: SHA, number: 4 });

      expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(ok({ prNumber: null }));
      expect(gh.list).not.toHaveBeenCalled();
    });

    it("fails an unreachable close, and the next attempt closes the PR", async () => {
      const taskId = await insertCodingTaskAt(tx, store, "cancelled", ASSIGNMENT);
      const branch = await makeDraftTask(tx, taskId, SHA);
      const gh = github({ branch, sha: SHA, number: 4 });
      gh.update.mockRejectedValueOnce(requestError(502));

      expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(
        err({ kind: "unreachable" }),
      );
      expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(ok({ prNumber: 4 }));
      expect(gh.update).toHaveBeenCalledTimes(2);
    });

    it("repeats a close whose result was lost without closing again", async () => {
      const taskId = await insertCodingTaskAt(tx, store, "cancelled", ASSIGNMENT);
      const branch = await makeDraftTask(tx, taskId, SHA);
      const gh = github({ branch, sha: SHA, number: 4 });
      await reconcileTaskPr(gh.deps, { taskId }, LIVE);

      expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(ok({ prNumber: 4 }));
      expect(gh.update).toHaveBeenCalledTimes(1);
    });

    it("logs a refused close and keeps the attached PR", async () => {
      const taskId = await insertCodingTaskAt(tx, store, "cancelled", ASSIGNMENT);
      const branch = await makeDraftTask(tx, taskId, SHA);
      const gh = github({ branch, sha: SHA, number: 4 });
      gh.update.mockRejectedValue(requestError(403));

      expect(await reconcileTaskPr(gh.deps, { taskId }, LIVE)).toEqual(ok({ prNumber: 4 }));
    });
  });
});
