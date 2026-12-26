import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Octokit } from "@octokit/rest";
import { err, ok } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { draftTipRef } from "../../agent/coding/fetch-task-tip.js";
import type { CodingStore } from "../../agent/coding/store/index.js";
import {
  codingRepoRow,
  codingTaskRow,
  identitySecrets,
  PARKED_PR_METADATA,
} from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { SkillDraftRow, SkillDraftStore } from "../store/drafts.js";
import { finishDraft } from "./finish-draft.js";
import type { SkillDraftState } from "./state.js";

const execFileP = promisify(execFile);
const LIVE = new AbortController().signal;
const [FIRST, SECOND] = [
  "01a02000-0000-7000-8000-000000000001",
  "01a02000-0000-7000-8000-000000000002",
];

let repo: string;
beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "cogmo-finish-draft-"));
  const git = (...args: string[]) => execFileP("git", ["-C", repo, ...args]);
  await git("init", "-q", "--bare");
  const { stdout: tree } = await git("hash-object", "-w", "-t", "tree", "/dev/null");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@cogmo"];
  const { stdout } = await git(...identity, "commit-tree", "-m", "attempt", tree.trim());
  for (const id of [FIRST, SECOND]) await git("update-ref", draftTipRef(id), stdout.trim());
});
afterEach(() => rm(repo, { recursive: true, force: true }));

const refs = async () =>
  (await execFileP("git", ["-C", repo, "for-each-ref", "--format=%(refname)"])).stdout.trim();

/** A draft of two tasks, whose PRs are numbered 1 and 2, ended in `state`. */
function harness(state: SkillDraftState) {
  const draftStore = mock<SkillDraftStore>();
  draftStore.getDraft.mockResolvedValue(mock<SkillDraftRow>({ state }));
  const codingStore = mock<CodingStore>();
  codingStore.listDraftTaskIds.mockResolvedValue([FIRST, SECOND]);
  codingStore.getTask.mockImplementation(async (_tx, id) => {
    const number = id === FIRST ? 1 : 2;
    return codingTaskRow({
      id,
      status: "pr_open",
      triggerSource: "skill_draft",
      worktreeAssignment: { type: "host-path", branch: `draft/${id}`, worktreePath: "/w" },
      prMetadata: { ...PARKED_PR_METADATA, number },
    });
  });
  codingStore.getRepoById.mockResolvedValue(
    codingRepoRow({ remoteUrl: "https://github.com/user/cogmo.git" }),
  );
  const get = vi.fn(async ({ pull_number }: { pull_number: number }) => ({
    data: {
      number: pull_number,
      html_url: `https://github.com/user/cogmo/pull/${pull_number}`,
      created_at: "2026-12-21T10:00:00Z",
      state: "open",
      merged: false,
      head: {
        ref: `draft/${pull_number === 1 ? FIRST : SECOND}`,
        sha: "a".repeat(40),
        repo: { full_name: "user/cogmo" },
      },
      base: { ref: "main", repo: { full_name: "user/cogmo" } },
    },
  }));
  const update = vi.fn(async (args: { pull_number: number; state: string }) => {
    const pull = await get(args);
    return { data: { ...pull.data, state: "closed" } };
  });
  // A partial client: the PR calls the use case makes.
  const octokit = { pulls: { get, update } } as unknown as Octokit;
  const finish = () =>
    finishDraft(
      {
        runInTx: fakeRunInTx,
        draftStore,
        codingStore,
        secretsStore: identitySecrets(),
        skillsRepoPath: repo,
        octokitFactory: () => octokit,
        githubRequestTimeoutMs: 1_000,
      },
      "d",
      LIVE,
    );
  const closed = () => update.mock.calls.map(([{ pull_number }]) => pull_number);
  return { finish, closed, update };
}

describe("finishDraft", () => {
  it("closes every PR of an abandoned draft, and deletes the refs", async () => {
    const h = harness({ status: "abandoned" });
    expect(await h.finish()).toEqual(ok(undefined));
    expect(h.closed()).toEqual([1, 2]);
    expect(await refs()).toBe("");
    // A repeat finds the refs gone.
    expect(await h.finish()).toEqual(ok(undefined));
  });

  it("keeps the PR of the task that went live", async () => {
    const h = harness({ status: "live", taskId: SECOND, deployId: SECOND });
    expect(await h.finish()).toEqual(ok(undefined));
    expect(h.closed()).toEqual([1]);
    expect(await refs()).toBe("");
  });

  it("asks for another attempt when GitHub doesn't answer, having gone on to the rest", async () => {
    const h = harness({ status: "abandoned" });
    h.update.mockRejectedValueOnce(new Error("socket hang up"));
    expect(await h.finish()).toEqual(err({ kind: "unreachable" }));
    expect(h.closed()).toEqual([1, 2]);
  });
});
