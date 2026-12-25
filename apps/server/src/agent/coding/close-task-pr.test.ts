import { RequestError } from "@octokit/request-error";
import type { Octokit } from "@octokit/rest";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SecretsStore } from "../../secrets/store/index.js";
import {
  codingRepoRow,
  codingTaskRow,
  FIXTURE_TASK_ID,
  identitySecrets,
} from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import { closeTaskPr } from "./close-task-pr.js";
import type { CodingStore, CodingTaskRow } from "./store/index.js";

const LIVE = new AbortController().signal;
const SHA = "b".repeat(40);
const BRANCH = `draft/${FIXTURE_TASK_ID}`;
const args = { taskId: FIXTURE_TASK_ID };

/** An ended task that published `SHA`, with no PR on its row. */
const PUBLISHED: Partial<CodingTaskRow> = {
  status: "cancelled",
  worktreeAssignment: { type: "host-path", branch: BRANCH, worktreePath: "/worktrees/t" },
  publishedCommit: { commitSha: SHA, treeSha: "0".repeat(40) },
};
/** The same with PR 4 on its row, in a repository the remote has since left. */
const RECORDED: Partial<CodingTaskRow> = {
  ...PUBLISHED,
  status: "pr_open",
  prMetadata: {
    url: "https://github.com/old-owner/library/pull/4",
    number: 4,
    branchSha: SHA,
    openedAt: "2026-12-21T10:00:00Z",
  },
};

interface PullOverrides {
  state?: "open" | "closed";
  merged?: boolean;
  ref?: string;
  headRepo?: string | null;
}

function pull(overrides: PullOverrides = {}) {
  const { state = "open", merged = false, ref = BRANCH, headRepo = "o/library" } = overrides;
  return {
    data: {
      number: 4,
      html_url: "https://github.com/o/library/pull/4",
      created_at: "2026-12-21T10:00:00Z",
      state,
      merged,
      head: { ref, sha: SHA, repo: headRepo === null ? null : { full_name: headRepo } },
      base: { ref: "main", repo: { full_name: "o/library" } },
    },
  };
}

function requestError(status: number, headers: Record<string, string> = {}): RequestError {
  const url = "https://api.github.com/repos/o/library/pulls/4";
  return new RequestError("refused", status, {
    request: { method: "GET", url, headers: {} },
    response: { status, url, headers, data: {} },
  });
}

function harness(
  row: Partial<CodingTaskRow>,
  opts: { secretsStore?: SecretsStore; signal?: AbortSignal; remoteUrl?: string } = {},
) {
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(codingTaskRow({ triggerSource: "skill_draft", ...row }));
  store.getRepoById.mockResolvedValue(
    codingRepoRow({ remoteUrl: opts.remoteUrl ?? "https://github.com/o/library.git" }),
  );
  const list = vi.fn<() => Promise<unknown>>().mockResolvedValue({ data: [] });
  const get = vi.fn<() => Promise<unknown>>().mockResolvedValue(pull());
  const update = vi.fn<() => Promise<unknown>>().mockResolvedValue(pull({ state: "closed" }));
  // A partial client: the PR calls the use case makes.
  const octokit = { pulls: { list, get, update } } as unknown as Octokit;
  const deps = {
    runInTx: fakeRunInTx,
    store,
    secretsStore: opts.secretsStore ?? identitySecrets(),
    octokitFactory: () => octokit,
    githubRequestTimeoutMs: 1_000,
  };
  return { list, get, update, close: () => closeTaskPr(deps, args, opts.signal ?? LIVE) };
}

describe("closeTaskPr", () => {
  it("refuses a task that is not terminal, asking GitHub nothing", async () => {
    const h = harness({ ...PUBLISHED, status: "pushed" });

    expect(await h.close()).toEqual(err({ kind: "task_running", status: "pushed" }));
    expect(h.list).not.toHaveBeenCalled();
  });

  it("throws the reason of a signal already aborted, whatever the row holds", async () => {
    const reason = new Error("cancelled");
    const signal = AbortSignal.abort(reason);

    await expect(harness({ ...PUBLISHED, publishedCommit: null }, { signal }).close()).rejects.toBe(
      reason,
    );
    await expect(
      harness(RECORDED, { signal, secretsStore: mock<SecretsStore>() }).close(),
    ).rejects.toBe(reason);
  });

  it("reports credentials_unavailable with no GitHub identity", async () => {
    const h = harness(RECORDED, { secretsStore: mock<SecretsStore>() });

    expect(await h.close()).toEqual(err({ kind: "credentials_unavailable" }));
    expect(h.get).not.toHaveBeenCalled();
  });

  describe("with no PR on the row", () => {
    it("closes an open PR from the task's branch at its published commit", async () => {
      const h = harness(PUBLISHED);
      h.list.mockResolvedValue({ data: [pull().data] });

      expect(await h.close()).toEqual(ok({ kind: "closed" }));
      expect(h.list).toHaveBeenCalledWith(expect.objectContaining({ head: `o:${BRANCH}` }));
      expect(h.update).toHaveBeenCalledWith(
        expect.objectContaining({ owner: "o", repo: "library", pull_number: 4, state: "closed" }),
      );
    });

    it("finds none when the branch is at another commit", async () => {
      const h = harness({
        ...PUBLISHED,
        publishedCommit: { commitSha: "c".repeat(40), treeSha: "0".repeat(40) },
      });
      h.list.mockResolvedValue({ data: [pull().data] });

      expect(await h.close()).toEqual(ok({ kind: "none" }));
      expect(h.update).not.toHaveBeenCalled();
    });

    it("finds none once the remote names no GitHub repository", async () => {
      const h = harness(PUBLISHED, { remoteUrl: "/srv/skills.git" });

      expect(await h.close()).toEqual(ok({ kind: "none" }));
      expect(h.list).not.toHaveBeenCalled();
    });

    it("looks nothing up for a task that published nothing", async () => {
      const h = harness({ ...PUBLISHED, publishedCommit: null });

      expect(await h.close()).toEqual(ok({ kind: "none" }));
      expect(h.list).not.toHaveBeenCalled();
    });

    it.each([
      [401, "auth_failed"],
      [403, "auth_failed"],
      [404, "unreachable"],
      [502, "unreachable"],
    ] as const)("reports a lookup answered %i as %s", async (status, kind) => {
      const h = harness(PUBLISHED);
      h.list.mockRejectedValue(requestError(status));

      expect(await h.close()).toEqual(err({ kind }));
    });
  });

  describe("with a PR on the row", () => {
    it("closes it in the repository its URL names", async () => {
      const h = harness(RECORDED);
      const at = { owner: "old-owner", repo: "library", pull_number: 4 };

      expect(await h.close()).toEqual(ok({ kind: "closed" }));
      expect(h.get).toHaveBeenCalledWith(expect.objectContaining(at));
      expect(h.update).toHaveBeenCalledWith(expect.objectContaining({ ...at, state: "closed" }));
      expect(h.list).not.toHaveBeenCalled();
    });

    it.each([
      ["already_closed", { state: "closed" }],
      ["merged", { state: "closed", merged: true }],
    ] as const)("reports %s and closes nothing", async (kind, overrides) => {
      const h = harness(RECORDED);
      h.get.mockResolvedValue(pull(overrides));

      expect(await h.close()).toEqual(ok({ kind }));
      expect(h.update).not.toHaveBeenCalled();
    });

    it.each([
      ["another branch", { ref: "feature" }],
      ["a fork's branch of the same name", { headRepo: "someone/library" }],
      ["a deleted repository's branch", { headRepo: null }],
    ] as const)("reports a PR from %s as not_found and closes nothing", async (_, overrides) => {
      const h = harness(RECORDED);
      h.get.mockResolvedValue(pull(overrides));

      expect(await h.close()).toEqual(err({ kind: "not_found" }));
      expect(h.update).not.toHaveBeenCalled();
    });

    it.each([
      [401, "auth_failed"],
      [403, "auth_failed"],
      [404, "not_found"],
      [422, "unreachable"],
    ] as const)("reports a read or a close answered %i as %s", async (status, kind) => {
      const read = harness(RECORDED);
      read.get.mockRejectedValue(requestError(status));
      const closing = harness(RECORDED);
      closing.update.mockRejectedValue(requestError(status));

      expect(await read.close()).toEqual(err({ kind }));
      expect(await closing.close()).toEqual(err({ kind }));
      expect(read.update).not.toHaveBeenCalled();
    });

    it("reports a close GitHub rate-limits as unreachable", async () => {
      const h = harness(RECORDED);
      h.update.mockRejectedValue(requestError(403, { "retry-after": "60" }));

      expect(await h.close()).toEqual(err({ kind: "unreachable" }));
    });

    it.each([
      ["a merge that came first", pull({ state: "closed", merged: true }), ok({ kind: "merged" })],
      ["a PR left open", pull(), err({ kind: "unreachable" })],
      ["a body that did not arrive", { data: "" }, err({ kind: "unreachable" })],
    ] as const)("reads %s from the close's answer", async (_, answer, expected) => {
      const h = harness(RECORDED);
      h.update.mockResolvedValue(answer);

      expect(await h.close()).toEqual(expected);
    });

    it.each([
      ["fails", () => Promise.reject(new Error("aborted"))],
      ["succeeds", () => Promise.resolve(pull({ state: "closed" }))],
    ])("throws the signal's reason when aborted as the close %s", async (_, settle) => {
      const controller = new AbortController();
      const h = harness(RECORDED, { signal: controller.signal });
      const reason = new Error("cancelled");
      h.update.mockImplementation(() => {
        controller.abort(reason);
        return settle();
      });

      await expect(h.close()).rejects.toBe(reason);
    });
  });
});
