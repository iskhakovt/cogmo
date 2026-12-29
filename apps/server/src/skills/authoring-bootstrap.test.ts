/**
 * End-to-end chain test for the skill-authoring boot path. Exercises the
 * three slices that have to compose correctly for `delegate_coding({ repo:
 * "skills" })` to round-trip on a fresh deployment:
 *
 *   1. `bootstrapSkillsRepo` pins the bare repo's HEAD to `refs/heads/main`
 *      (otherwise the `pre-receive` hook's main-gate doesn't apply and a
 *      pre-first-register clone gets an empty `master` worktree).
 *   2. `ensureSkillsCodingRepo` writes the `coding_repos` row that
 *      `delegate_coding` resolves by name (otherwise the agent hits "Repo
 *      not registered: skills" even though the bare repo is on disk).
 *   3. `register` reads the feature branch under `refs/heads/*` of the
 *      bare repo, where auto-registration's fetch lands it.
 *
 * Each slice has its own unit test in `repo.test.ts` /
 * `auto-register-skill.test.ts` / `runner.register.test.ts`. This test only
 * adds value at the seam: a regression in any one of the three would let
 * those siloed tests still pass while breaking the chain. The flow mirrors
 * a skills-repo task: its worktree clones the bare repo, verify pushes the
 * feature branch to the remote, the branch is fetched back into the bare
 * repo, then `register_skill` advances `main`.
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { DrizzleCodingStore } from "../agent/coding/store/index.js";
import { allocateWorktree } from "../agent/coding/worktree.js";
import type { Database, Transactor } from "../db/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { mockMcpStore } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { deployDrafts } from "../test/skill-drafts.js";
import { offlineWasm } from "../test/skills-fixtures.js";
import { migrateSkillsLayout } from "./migrate-layout.js";
import { bootstrapSkillsRepo, ensureSkillsCodingRepo, SKILLS_CODING_REPO_NAME } from "./repo.js";
import { SkillRunnerImpl } from "./runner.js";
import { DrizzleSkillStore } from "./store/index.js";

const execFileP = promisify(execFile);

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let codingStore: DrizzleCodingStore;
let skillStore: DrizzleSkillStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  codingStore = new DrizzleCodingStore();
  skillStore = new DrizzleSkillStore();
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const ECHO_MANIFEST = `---
name: hn_digest
description: a wasm skill that surfaces Hacker News top stories
tier: wasm
inputs:
  type: object
  properties:
    count:
      type: integer
  required: []
outputs:
  type: object
  properties:
    stories:
      type: array
      items:
        type: object
  required:
    - stories
---

# HN Digest
`;

const ECHO_BODY = `
async def run(inputs, ctx):
    return {"stories": []}
`;

interface Repos {
  /** The skill library bare repo — `$COGMO_SKILLS_PATH` in production. */
  skillsBare: string;
  /** Stand-in for the GitHub/Gitea remote that verify pushes to. */
  remoteBare: string;
  /** The task's worktree, a clone of `skillsBare`. */
  taskWorktree: string;
  cleanup: () => Promise<void>;
}

async function setupRepos(): Promise<Repos> {
  const root = await mkdtemp(join(tmpdir(), "authoring-bootstrap-"));
  const skillsBare = join(root, "skills.git");
  const remoteBare = join(root, "remote.git");
  const taskWorktree = join(root, "task-worktree");

  // Skill library: production code path.
  await bootstrapSkillsRepo({ path: skillsBare });

  // Stand-in remote: just a bare repo on disk that the worktree pushes to.
  // In production this is the operator-attached GitHub/Gitea URL.
  await execFileP("git", ["init", "--bare", "--initial-branch=main", remoteBare]);

  // Attach the stand-in remote as origin on the skills bare repo. In
  // production this is the wizard / `cogmo migrate-skills-remote` step;
  // `ensureSkillsCodingRepo` reads this origin to fill `coding_repos.remote_url`.
  await execFileP("git", ["-C", skillsBare, "remote", "add", "origin", remoteBare]);

  return {
    skillsBare,
    remoteBare,
    taskWorktree,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function pushFeatureBranchToRemote(opts: {
  worktree: string;
  branch: string;
  manifest: string;
  body: string;
}): Promise<string> {
  const dir = join(opts.worktree, "skills", "hn_digest");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), opts.manifest);
  await writeFile(join(dir, "skill.py"), opts.body);
  await execFileP("git", ["-C", opts.worktree, "add", "."]);
  await execFileP("git", ["-C", opts.worktree, "commit", "-m", `add ${opts.branch}`]);
  const sha = (await execFileP("git", ["-C", opts.worktree, "rev-parse", "HEAD"])).stdout.trim();
  await execFileP("git", [
    "-C",
    opts.worktree,
    "push",
    "-f",
    "origin",
    `HEAD:refs/heads/${opts.branch}`,
  ]);
  return sha;
}

async function refExists(repo: string, ref: string): Promise<boolean> {
  try {
    await execFileP("git", ["-C", repo, "rev-parse", "--verify", ref]);
    return true;
  } catch {
    return false;
  }
}

async function readHead(repo: string): Promise<string> {
  const { stdout } = await execFileP("git", ["-C", repo, "symbolic-ref", "HEAD"]);
  return stdout.trim();
}

describe("skill authoring bootstrap — boot → fetch → register chain", () => {
  let repos: Repos;

  beforeEach(async () => {
    repos = await setupRepos();
  });

  afterEach(async () => {
    await repos.cleanup();
  });

  it("boot wires both halves; the task's push, the fetch back and register advance main", async () => {
    // ─── Boot ───────────────────────────────────────────────────────
    // `bootstrapSkillsRepo` already ran in setupRepos. Run the DB half
    // here so the test exercises the production ordering. The bare
    // repo's HEAD assertion is the regression check for the
    // master-default-branch bug — without the symbolic-ref pin, HEAD
    // would still point at master on hosts whose `init.defaultBranch`
    // hasn't been set to main.
    expect(await readHead(repos.skillsBare)).toBe("refs/heads/main");

    const ensureResult = await ensureSkillsCodingRepo(
      { runInTx: tx, codingStore },
      { skillsRepoPath: repos.skillsBare },
    );
    expect(ensureResult.kind).toBe("created");
    if (ensureResult.kind === "created") {
      expect(ensureResult.name).toBe(SKILLS_CODING_REPO_NAME);
      expect(ensureResult.localPath).toBe(repos.skillsBare);
      expect(ensureResult.remoteUrl).toBe(repos.remoteBare);
    }

    const row = await tx((trx) => codingStore.getRepoByName(trx, SKILLS_CODING_REPO_NAME));
    expect(row).toBeDefined();
    expect(row?.localPath).toBe(repos.skillsBare);
    expect(row?.defaultBranch).toBe("main");
    expect(row?.allowedBackends).toEqual(["claude"]);
    expect(row?.maxConcurrentTasks).toBe(1);

    // The boot's layout commit, then the task's worktree: a clone of the
    // bare repo on the task branch, its `origin` the remote
    // (allocate-task-worktree).
    await migrateSkillsLayout({ runInTx: tx, store: skillStore }, repos.skillsBare);
    const branch = "cogmo/hn-digest";
    await allocateWorktree({
      repoPath: repos.skillsBare,
      branch,
      worktreePath: repos.taskWorktree,
      remoteUrl: repos.remoteBare,
      baseSha: null,
      seed: null,
    });
    // A hermetic identity, so commits are deterministic across machines.
    await execFileP("git", ["-C", repos.taskWorktree, "config", "user.email", "task@test"]);
    await execFileP("git", ["-C", repos.taskWorktree, "config", "user.name", "task"]);
    await execFileP("git", ["-C", repos.taskWorktree, "config", "commit.gpgsign", "false"]);

    // ─── Verify's push ──────────────────────────────────────────────
    // Commit the skill's files on the task branch, push it to origin.
    const sha = await pushFeatureBranchToRemote({
      worktree: repos.taskWorktree,
      branch,
      manifest: ECHO_MANIFEST,
      body: ECHO_BODY,
    });

    // Pre-fetch: the feature branch exists on the remote but NOT in the
    // bare skill library.
    expect(await refExists(repos.remoteBare, `refs/heads/${branch}`)).toBe(true);
    expect(await refExists(repos.skillsBare, `refs/heads/${branch}`)).toBe(false);

    // ─── Host-side fetch into the bare repo ─────────────────────────
    // Auto-registration's fetch: the remote by URL, the branch straight
    // into `refs/heads/<branch>`, where `register` reads it.
    await execFileP("git", [
      "-C",
      repos.skillsBare,
      "fetch",
      "-q",
      repos.remoteBare,
      `+${branch}:${branch}`,
    ]);

    expect(await refExists(repos.skillsBare, `refs/heads/${branch}`)).toBe(true);

    // ─── Register ───────────────────────────────────────────────────
    // The fetched branch is now visible to the skill runner. `register`
    // reads SKILL.md + skill.py at the branch tip and advances main.
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      store: skillStore,
      runInTx: tx,
      drafts: deployDrafts(),
      secretsStore: mock<SecretsStore>(),
      mcpStore: mockMcpStore(),
      userTimezone: "UTC",
      // Unscheduled skill: the identity never reaches a row.
      defaultRunAs: { userId: "user-1", profileId: "profile-1" },
      skillsRepoPath: repos.skillsBare,
      ...offlineWasm(repos.skillsBare),
    });

    const registerResult = await runner.register({ branch, origin: { kind: "owner" } });
    expect(registerResult.status).toBe("live");
    expect(registerResult.name).toBe("hn_digest");
    expect(registerResult.gitSha).toBe(sha);

    // main now points at the feature-branch tip.
    const mainSha = (
      await execFileP("git", ["-C", repos.skillsBare, "rev-parse", "refs/heads/main"])
    ).stdout.trim();
    expect(mainSha).toBe(sha);

    // DB row reflects the registered skill.
    const skill = await tx((trx) => skillStore.getSkillByName(trx, "hn_digest"));
    expect(skill?.gitSha).toBe(sha);
    expect(skill?.disabled).toBe(false);
  }, 30_000);

  it("ensureSkillsCodingRepo is idempotent across re-boots", async () => {
    // Simulates two boots of the cogmo daemon against the same DB. The
    // second call must not throw a UNIQUE-violation on `coding_repos.name`
    // and, when the bare repo's origin hasn't changed, must report
    // `unchanged` and leave the row's values as they were.
    const first = await ensureSkillsCodingRepo(
      { runInTx: tx, codingStore },
      { skillsRepoPath: repos.skillsBare },
    );
    expect(first.kind).toBe("created");

    const second = await ensureSkillsCodingRepo(
      { runInTx: tx, codingStore },
      { skillsRepoPath: repos.skillsBare },
    );
    expect(second.kind).toBe("unchanged");
    if (second.kind === "unchanged") {
      expect(second.localPath).toBe(repos.skillsBare);
      expect(second.remoteUrl).toBe(repos.remoteBare);
    }
  });

  it("ensureSkillsCodingRepo lands on a row its snapshot cannot see", async () => {
    // Stands in for a concurrent bootstrap whose row this transaction's
    // snapshot can't see: PGlite has one connection, so the read is stubbed
    // empty. The write must land on the existing row, not fail on
    // `coding_repos_name_unique`; `keyed-insert.integration.test.ts` races two
    // real connections.
    const first = await ensureSkillsCodingRepo(
      { runInTx: tx, codingStore },
      { skillsRepoPath: repos.skillsBare },
    );
    expect(first.kind).toBe("created");

    const staleRead = vi.spyOn(codingStore, "getRepoByName").mockResolvedValue(undefined);
    try {
      const second = await ensureSkillsCodingRepo(
        { runInTx: tx, codingStore },
        { skillsRepoPath: repos.skillsBare },
      );
      expect(second.kind).toBe("unchanged");
    } finally {
      staleRead.mockRestore();
    }
    const rows = await tx((trx) => codingStore.listRepos(trx));
    expect(rows.filter((r) => r.name === SKILLS_CODING_REPO_NAME)).toHaveLength(1);
  });
});
