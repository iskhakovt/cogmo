import type { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";
import type { GitHubIdentity } from "../../secrets/github.js";
import { codingRepoRow, codingTaskRow } from "../../test/coding-fixtures.js";
import type { CodingTaskRow } from "./store/index.js";
import { readTaskPullRequest } from "./task-pull-request.js";

const BRANCH = "cogmo/t";
const PUBLISHED: Partial<CodingTaskRow> = {
  publishedCommit: { commitSha: "b".repeat(40), treeSha: "0".repeat(40) },
};
const RECORDED: Partial<CodingTaskRow> = {
  ...PUBLISHED,
  prMetadata: {
    url: "https://github.com/old-owner/library/pull/4",
    number: 4,
    branchSha: "b".repeat(40),
    openedAt: "2026-12-01T10:00:00Z",
  },
};

function pull(number: number, closedAt: string | null, ref = BRANCH, headRepo = "o/library") {
  return {
    number,
    state: closedAt === null ? "open" : "closed",
    closed_at: closedAt,
    head: { ref, repo: { full_name: headRepo } },
    base: { repo: { full_name: "o/library" } },
  };
}

async function read(
  row: Partial<CodingTaskRow>,
  answers: { get?: unknown; list?: unknown[] | Error },
) {
  const get = vi.fn().mockResolvedValue({ data: answers.get });
  const list = vi.fn<() => Promise<unknown>>();
  if (answers.list instanceof Error) list.mockRejectedValue(answers.list);
  else list.mockResolvedValue({ data: answers.list });
  const result = await readTaskPullRequest(
    {
      // A partial client: the reads the use case makes.
      octokitFactory: () => ({ pulls: { get, list } }) as unknown as Octokit,
      githubRequestTimeoutMs: 1_000,
    },
    { pat: "pat" } as unknown as GitHubIdentity,
    codingTaskRow(row),
    codingRepoRow({ remoteUrl: "https://github.com/o/library.git" }),
    BRANCH,
    new AbortController().signal,
  );
  return { result, get, list };
}

describe("readTaskPullRequest", () => {
  it("asks nothing for a task that published nothing", async () => {
    const { result, get, list } = await read({ publishedCommit: null, prMetadata: null }, {});

    expect(result._unsafeUnwrap()).toEqual({ kind: "none" });
    expect(get).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it("reads the recorded one in the repository it was opened in", async () => {
    const { result, get } = await read(RECORDED, { get: pull(4, "2026-12-05T00:00:00Z") });

    expect(result._unsafeUnwrap()).toEqual({
      kind: "closed",
      number: 4,
      closedAt: new Date("2026-12-05T00:00:00Z"),
    });
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "old-owner", repo: "library", pull_number: 4 }),
    );
  });

  it.each([
    ["open", pull(4, null), { kind: "open" }],
    ["closed with no time", { ...pull(4, null), state: "closed" }, null],
    ["another branch's", pull(4, "2026-12-05T00:00:00Z", "other"), null],
    ["not a pull request", { message: "hello" }, null],
  ])("a recorded one that is %s", async (_name, answer, expected) => {
    const { result } = await read(RECORDED, { get: answer });

    if (expected === null) expect(result._unsafeUnwrapErr().kind).toBe("unreadable");
    else expect(result._unsafeUnwrap()).toEqual(expected);
  });

  describe("published, with none recorded", () => {
    it("takes the last closed of its branch", async () => {
      const { result, list } = await read(PUBLISHED, {
        list: [
          pull(7, "2026-12-03T00:00:00Z"),
          pull(8, "2026-12-09T00:00:00Z"),
          pull(9, "2026-12-20T00:00:00Z", BRANCH, "fork/library"),
        ],
      });

      expect(result._unsafeUnwrap()).toMatchObject({ kind: "closed", number: 8 });
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ head: `o:${BRANCH}`, state: "all" }),
      );
    });

    it("counts as open while any is", async () => {
      const { result } = await read(PUBLISHED, {
        list: [pull(7, "2026-12-03T00:00:00Z"), pull(8, null)],
      });

      expect(result._unsafeUnwrap()).toEqual({ kind: "open" });
    });

    it("has none when GitHub lists none, and is unreadable when it can't say", async () => {
      expect((await read(PUBLISHED, { list: [] })).result._unsafeUnwrap()).toEqual({
        kind: "none",
      });
      expect(
        (await read(PUBLISHED, { list: new Error("503") })).result._unsafeUnwrapErr().kind,
      ).toBe("unreadable");
    });
  });
});
