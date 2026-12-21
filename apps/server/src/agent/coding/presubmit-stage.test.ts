import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { GitHubIdentity } from "../../secrets/github.js";
import { SKILLS_CODING_REPO_NAME } from "../../skills/repo.js";
import type { RegisterDryRun } from "../../skills/runner.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { nullStepSendEvent, recordingStepRun } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { CodingRun } from "./coding-run.js";
import { type PresubmitDeps, runPresubmit } from "./presubmit-stage.js";
import { type CodingRepoRow, type CodingTaskStatus, DrizzleCodingStore } from "./store/index.js";
import { PRESUBMIT_FIX_PASSES, type PresubmitVerdict } from "./types.js";

const execFileP = promisify(execFile);
const git = async (...args: string[]) => (await execFileP("git", args)).stdout.trim();

const BRANCH = "cogmo/abc12345";
const IDENTITY: GitHubIdentity = {
  pat: "ghp_test",
  sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
  sshPublicKey: "ssh-ed25519 AAAA",
  login: "cogmo-bot",
  id: "12345",
};

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCodingStore();
let root: string;
let upstream: string;
let bare: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cogmo-presubmit-"));
  upstream = join(root, "upstream");
  bare = join(root, "skills.git");
  await git("init", "-q", "-b", "main", upstream);
  await git(
    "-C",
    upstream,
    "-c",
    "user.email=t@cogmo",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  await git("init", "-q", "--bare", bare);
});

afterEach(async () => {
  await truncateAll(db);
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

afterAll(async () => {
  await close();
});

/** Pushes `BRANCH` upstream with one more commit; its tip. */
async function pushBranch(): Promise<string> {
  await git("-C", upstream, "checkout", "-q", "-B", BRANCH);
  await git(
    "-C",
    upstream,
    "-c",
    "user.email=t@cogmo",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "skill",
  );
  return git("-C", upstream, "rev-parse", "HEAD");
}

async function seed(
  status: CodingTaskStatus,
  name: string,
): Promise<{ taskId: string; repo: CodingRepoRow }> {
  const repo = await tx((trx) =>
    store
      .insertRepo(trx, {
        name,
        localPath: bare,
        defaultBranch: "main",
        remoteUrl: upstream,
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        taskTokenBudget: 100_000,
        taskWallTimeSeconds: 60,
        maxConcurrentTasks: 1,
      })
      .then(expectOk),
  );
  const task = await tx((trx) =>
    store.insertTask(trx, {
      repoId: repo.id,
      goal: "write a skill",
      triggerSource: "user",
      backend: "claude",
    }),
  );
  await parkCodingTaskAt(tx, store, task.id, status);
  return { taskId: task.id, repo };
}

function harness(taskId: string, runId: string) {
  const recording = recordingStepRun();
  const skillRunner = mock<PresubmitDeps["skillRunner"]>();
  const run: CodingRun = {
    taskId,
    runId,
    stepRun: recording.stepRun,
    stepSendEvent: nullStepSendEvent(),
    log: logger.child({ taskId }),
  };
  const deps = {
    runInTx: tx,
    store,
    presubmit: { skillRunner, skillsRepoPath: bare, releaseVersion: "2.17.0" },
  };
  return { run, deps, skillRunner, steps: recording.ids };
}

const verdictOf = async (taskId: string) =>
  (await tx((trx) => store.getTask(trx, taskId)))?.presubmitVerdict ?? null;
const scratchRefs = () => git("-C", bare, "for-each-ref", "refs/cogmo-presubmit/");

describe("runPresubmit", () => {
  it("plans no step on another repo than the skills repo", async () => {
    const { taskId, repo } = await seed("verifying", "cogmo");
    const h = harness(taskId, "verify-run-1");

    await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: "a".repeat(40),
      identity: IDENTITY,
      fixPass: 0,
    });

    expect(h.steps).toEqual([]);
    expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
  });

  it("dry-runs the fetched tip and records the verdict under the run's key, the scratch ref gone", async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const h = harness(taskId, "verify-run-1");
    const refused: RegisterDryRun = {
      kind: "refused",
      sha,
      findings: ["ruff: skills/echo/skill.py:1:1: E501"],
    };
    h.skillRunner.checkRegister.mockResolvedValue(refused);

    await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: 0,
    });

    expect(h.steps).toEqual(["presubmit"]);
    expect(h.skillRunner.checkRegister).toHaveBeenCalledWith({
      sha,
      signal: expect.any(AbortSignal),
    });
    expect(await verdictOf(taskId)).toEqual({
      ...refused,
      runId: "verify-run-1",
      fixPass: 0,
      checkedAt: expect.any(String),
      releaseVersion: "2.17.0",
    });
    expect(await scratchRefs()).toBe("");
  });

  it("a re-run after its own write returns the stored verdict with no second dry run; a later run judges afresh", async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const args = { repo, branch: BRANCH, branchSha: sha, identity: IDENTITY, fixPass: 0 };
    // Each call stands for the step running again: Inngest recorded no result.
    const results: unknown[] = [];
    const h = harness(taskId, "verify-run-1");
    h.run.stepRun = async (_id, fn) => {
      const result = await fn();
      results.push(result);
      return result;
    };
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "notify" });

    await runPresubmit(h.run, h.deps, args);
    await runPresubmit(h.run, h.deps, args);

    expect(h.skillRunner.checkRegister).toHaveBeenCalledTimes(1);
    expect(results[1]).toEqual(results[0]);
    expect(results[1]).toEqual({ verdict: await verdictOf(taskId) });

    const later = harness(taskId, "verify-run-2");
    later.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "auto" });
    await runPresubmit(later.run, later.deps, args);
    expect(later.skillRunner.checkRegister).toHaveBeenCalledTimes(1);
    expect(await verdictOf(taskId)).toMatchObject({ runId: "verify-run-2", riskTier: "auto" });
  });

  it("judges nothing when another push moved the branch, or the fetch fails", async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const h = harness(taskId, "verify-run-1");

    await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: "c".repeat(40),
      identity: IDENTITY,
      fixPass: 0,
    });
    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      sha,
      cause: "branch_moved",
    });

    const fresh = harness(taskId, "verify-run-2");
    // A name long enough that git's error passes the verdict's 400 code points.
    const missing = `cogmo/missing-${"😀".repeat(300)}`;
    await runPresubmit(fresh.run, fresh.deps, {
      repo,
      branch: missing,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: 0,
    });
    const failed = expectDefined(await verdictOf(taskId), "the verdict");
    expect(failed).toMatchObject({
      kind: "unavailable",
      sha: null,
      cause: "fetch_failed",
      detail: expect.stringMatching(/^git -C .* fetch .*cogmo\/missing-😀+…$/u),
    });
    assertKind(failed, "unavailable");
    expect(Array.from(failed.detail)).toHaveLength(400);
    expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
    expect(fresh.skillRunner.checkRegister).not.toHaveBeenCalled();
    expect(await scratchRefs()).toBe("");
  });

  it("judges nothing at the deadline, and fails the step on any other throw", async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const args = { repo, branch: BRANCH, branchSha: sha, identity: IDENTITY, fixPass: 0 };
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockImplementation(async ({ signal }) => {
      deadline.abort(new DOMException("signal timed out", "TimeoutError"));
      throw signal.reason;
    });

    await runPresubmit(h.run, h.deps, args);
    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      sha,
      cause: "deadline",
      detail: "signal timed out",
    });

    vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    const broken = harness(taskId, "verify-run-2");
    broken.skillRunner.checkRegister.mockRejectedValue(new Error("a bug"));
    await expect(runPresubmit(broken.run, broken.deps, args)).rejects.toThrow("a bug");
    expect(await verdictOf(taskId)).toMatchObject({ runId: "verify-run-1" });
    expect(await scratchRefs()).toBe("");

    // A deadline that passes during the fetch leaves no sha to name.
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    const late = harness(taskId, "verify-run-3");
    await runPresubmit(late.run, late.deps, args);
    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      sha: null,
      cause: "deadline",
      runId: "verify-run-3",
    });
    expect(late.skillRunner.checkRegister).not.toHaveBeenCalled();
  });

  /**
   * The stage's deadline, which `expire` lets pass once the dry run is under
   * way, as a stalled sandbox create, which takes no signal, keeps it.
   */
  function stageDeadline(): { expire(): void } {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    return {
      expire: () => {
        setTimeout(() => deadline.abort(new DOMException("signal timed out", "TimeoutError")), 20);
      },
    };
  }

  it("a dry run whose create never resolves still yields unavailable at the deadline", {
    timeout: 5_000,
  }, async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const h = harness(taskId, "verify-run-1");
    const deadline = stageDeadline();
    h.skillRunner.checkRegister.mockImplementation(() => {
      deadline.expire();
      return new Promise<never>(() => {});
    });

    await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: 0,
    });

    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      sha,
      cause: "deadline",
      detail: "signal timed out",
      runId: "verify-run-1",
    });
    expect(await scratchRefs()).toBe("");
  });

  it("a dry run that settles past its deadline changes no verdict, and its late failure is logged", {
    timeout: 5_000,
  }, async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const args = { repo, branch: BRANCH, branchSha: sha, identity: IDENTITY, fixPass: 0 };
    const late = Promise.withResolvers<RegisterDryRun>();
    const h = harness(taskId, "verify-run-1");
    const warn = vi.spyOn(h.run.log, "warn");
    const deadline = stageDeadline();
    h.skillRunner.checkRegister.mockImplementation(() => {
      deadline.expire();
      return late.promise;
    });

    await runPresubmit(h.run, h.deps, args);
    const recorded = await verdictOf(taskId);
    late.reject(new Error("sandbox create gave up"));

    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        { err: expect.objectContaining({ message: "sandbox create gave up" }) },
        "presubmit: the dry run left at its deadline failed",
      ),
    );
    expect(recorded).toMatchObject({ kind: "unavailable", cause: "deadline" });
    expect(await verdictOf(taskId)).toEqual(recorded);
  });

  it("a dry run that honours its deadline and rejects with the signal's reason logs no failure", {
    timeout: 5_000,
  }, async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const args = { repo, branch: BRANCH, branchSha: sha, identity: IDENTITY, fixPass: 0 };
    const late = Promise.withResolvers<RegisterDryRun>();
    const h = harness(taskId, "verify-run-1");
    const warn = vi.spyOn(h.run.log, "warn");
    const deadline = stageDeadline();
    let given: AbortSignal | undefined;
    h.skillRunner.checkRegister.mockImplementation(({ signal }) => {
      deadline.expire();
      given = signal;
      return late.promise;
    });

    await runPresubmit(h.run, h.deps, args);
    const signal = expectDefined(given, "the dry run's signal");
    expect(signal.aborted).toBe(true);
    late.reject(signal.reason);
    await new Promise((resolve) => setImmediate(resolve));

    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      "presubmit: the dry run left at its deadline failed",
    );
    expect(await verdictOf(taskId)).toMatchObject({ kind: "unavailable", cause: "deadline" });
  });

  it("a scratch ref that will not delete is logged, and the verdict still recorded", async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const h = harness(taskId, "verify-run-1");
    const warn = vi.spyOn(h.run.log, "warn");
    const ref = `refs/cogmo-presubmit/${taskId}`;
    h.skillRunner.checkRegister.mockImplementation(async () => {
      // Another writer's lock on the ref, which `update-ref -d` cannot take.
      await writeFile(join(bare, `${ref}.lock`), "");
      return { kind: "passed", sha, riskTier: "notify" };
    });

    await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: 0,
    });

    expect(await verdictOf(taskId)).toMatchObject({ kind: "passed", runId: "verify-run-1" });
    expect(await git("-C", bare, "rev-parse", ref)).toBe(sha);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ ref }),
      "presubmit: scratch ref not deleted; outside refs/heads/ it is inert",
    );
  });

  it("a refusal with no pass left fails the task presubmit_refused, its findings cut at 8 KiB at a finding boundary", async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const h = harness(taskId, "verify-run-1");
    const findings = Array.from(
      { length: 100 },
      (_, i) => `ruff: skills/echo/skill.py:${i + 1}:1: E501 ${"é".repeat(150)}`,
    );
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "refused", sha, findings });

    const exit = await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: PRESUBMIT_FIX_PASSES,
    });

    assertKind(exit, "fail");
    expect(exit.failure.reason).toBe("presubmit_refused");
    const lines = exit.failure.detail.split("\n");
    const kept = lines.slice(0, -1);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(findings.slice(0, kept.length));
    expect(lines.at(-1)).toBe(`[${findings.length - kept.length} more findings]`);
    expect(Buffer.byteLength(exit.failure.detail)).toBeLessThanOrEqual(8 * 1024);
    const withOneMore = [...findings.slice(0, kept.length + 1), "[0 more findings]"].join("\n");
    expect(Buffer.byteLength(withOneMore)).toBeGreaterThan(8 * 1024);
  });

  it.each([0, 1])(
    "a refusal at pass %i, keyed to the run and pass, is handed back carrying its failure",
    async (fixPass) => {
      const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
      const sha = await pushBranch();
      const h = harness(taskId, "verify-run-1");
      const findings = ["ruff: skills/echo/skill.py:1:1: E501"];
      h.skillRunner.checkRegister.mockResolvedValue({ kind: "refused", sha, findings });

      const exit = await runPresubmit(h.run, h.deps, {
        repo,
        branch: BRANCH,
        branchSha: sha,
        identity: IDENTITY,
        fixPass,
      });

      expect(exit).toEqual({
        kind: "hand_back",
        failure: { reason: "presubmit_refused", detail: findings[0] },
      });
      expect(await verdictOf(taskId)).toMatchObject({ runId: "verify-run-1", fixPass });
    },
  );

  describe("a refusal an earlier pass stored", () => {
    /** The row's verdict as pass 0's verify run left it, refusing `sha` under `releaseVersion`. */
    async function storeEarlierRefusal(taskId: string, sha: string, releaseVersion: string) {
      const earlier: PresubmitVerdict = {
        kind: "refused",
        sha,
        findings: ["ruff: E501"],
        runId: "verify-run-0",
        fixPass: 0,
        checkedAt: "2026-08-20T00:01:30.000Z",
        releaseVersion,
      };
      await tx((trx) => store.setTaskPresubmitVerdict(trx, taskId, earlier));
      return earlier;
    }

    it("for the same tip and release is returned under that pass's key with no dry run or write, and fails the task", async () => {
      const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
      const sha = await pushBranch();
      const earlier = await storeEarlierRefusal(taskId, sha, "2.17.0");
      const results: unknown[] = [];
      const h = harness(taskId, "verify-run-1");
      h.run.stepRun = async (_id, fn) => {
        const result = await fn();
        results.push(result);
        return result;
      };

      const exit = await runPresubmit(h.run, h.deps, {
        repo,
        branch: BRANCH,
        branchSha: sha,
        identity: IDENTITY,
        fixPass: 1,
      });

      expect(results).toEqual([{ verdict: earlier }]);
      expect(exit).toEqual({
        kind: "fail",
        failure: { reason: "presubmit_refused", detail: "ruff: E501" },
      });
      expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
      expect(await verdictOf(taskId)).toEqual(earlier);
      expect(await scratchRefs()).toBe("");
    });

    it.each([
      { name: "a new release", release: "2.16.0", tip: (sha: string) => sha },
      { name: "a moved tip", release: "2.17.0", tip: () => "d".repeat(40) },
    ])("under $name gets a fresh dry run", async ({ release, tip }) => {
      const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
      const sha = await pushBranch();
      await storeEarlierRefusal(taskId, tip(sha), release);
      const h = harness(taskId, "verify-run-1");
      h.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "auto" });

      const exit = await runPresubmit(h.run, h.deps, {
        repo,
        branch: BRANCH,
        branchSha: sha,
        identity: IDENTITY,
        fixPass: 1,
      });

      expect(exit).toEqual({ kind: "proceed" });
      expect(h.skillRunner.checkRegister).toHaveBeenCalledTimes(1);
      expect(await verdictOf(taskId)).toMatchObject({
        kind: "passed",
        runId: "verify-run-1",
        fixPass: 1,
      });
    });
  });

  it("a stale base fails the task presubmit_stale_base naming both shas", async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const mainSha = "e".repeat(40);
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "stale_base", sha, mainSha });

    const exit = await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: 0,
    });

    expect(exit).toEqual({
      kind: "fail",
      failure: {
        reason: "presubmit_stale_base",
        detail: `main is at ${mainSha}, and the pushed tip ${sha} does not contain it. Merge main into the branch and register it by hand.`,
      },
    });
  });

  it("a passed or unavailable verdict and another repo all proceed", async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const args = { repo, branch: BRANCH, branchSha: sha, identity: IDENTITY, fixPass: 0 };
    const passed = harness(taskId, "verify-run-1");
    passed.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "auto" });
    expect(await runPresubmit(passed.run, passed.deps, args)).toEqual({ kind: "proceed" });

    const moved = harness(taskId, "verify-run-2");
    expect(
      await runPresubmit(moved.run, moved.deps, { ...args, branchSha: "c".repeat(40) }),
    ).toEqual({ kind: "proceed" });
    expect(await verdictOf(taskId)).toMatchObject({ kind: "unavailable", runId: "verify-run-2" });

    const other = harness(taskId, "verify-run-3");
    const otherRepo = await seed("verifying", "cogmo");
    expect(await runPresubmit(other.run, other.deps, { ...args, repo: otherRepo.repo })).toEqual({
      kind: "proceed",
    });
    expect(other.steps).toEqual([]);
  });

  it("leaves the row of a task that left verifying during the dry run as it is", async () => {
    const { taskId, repo } = await seed("pushed", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "notify" });

    await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: 0,
    });

    expect(h.skillRunner.checkRegister).toHaveBeenCalledTimes(1);
    expect(
      expectDefined(await tx((trx) => store.getTask(trx, taskId)), "task").presubmitVerdict,
    ).toBeNull();
  });

  it("a signal aborted before the stage judges returns aborted, with no dry run and no verdict", async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "notify" });

    const exit = await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: 0,
      signal: AbortSignal.abort(),
    });

    expect(exit).toEqual({ kind: "aborted" });
    expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
    expect(await verdictOf(taskId)).toBeNull();
    expect(await scratchRefs()).toBe("");
  });

  it("a signal that never aborts changes nothing: the dry run's verdict, and the deadline's", {
    timeout: 5_000,
  }, async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const args = {
      repo,
      branch: BRANCH,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: 0,
      signal: new AbortController().signal,
    };
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "notify" });

    expect(await runPresubmit(h.run, h.deps, args)).toEqual({ kind: "proceed" });
    expect(await verdictOf(taskId)).toMatchObject({ kind: "passed", runId: "verify-run-1" });

    const late = harness(taskId, "verify-run-2");
    const deadline = stageDeadline();
    late.skillRunner.checkRegister.mockImplementation(() => {
      deadline.expire();
      return new Promise<never>(() => {});
    });
    expect(await runPresubmit(late.run, late.deps, args)).toEqual({ kind: "proceed" });
    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      cause: "deadline",
      runId: "verify-run-2",
    });
  });

  it("a deadline and a caller both aborted at the fetch keep the deadline's verdict", {
    timeout: 5_000,
  }, async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const args = { repo, branch: BRANCH, branchSha: sha, identity: IDENTITY, fixPass: 0 };
    const timedOut = new DOMException("signal timed out", "TimeoutError");

    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(timedOut));
    const atFetch = harness(taskId, "verify-run-1");
    const fetchExit = await runPresubmit(atFetch.run, atFetch.deps, {
      ...args,
      signal: AbortSignal.abort(),
    });
    expect(fetchExit).toEqual({ kind: "proceed" });
    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      sha: null,
      cause: "deadline",
      runId: "verify-run-1",
    });
  });

  it("a deadline that passed during the dry run before a late abort keeps its verdict", {
    timeout: 5_000,
  }, async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const args = { repo, branch: BRANCH, branchSha: sha, identity: IDENTITY, fixPass: 0 };
    const timedOut = new DOMException("signal timed out", "TimeoutError");
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const caller = new AbortController();
    const atDryRun = harness(taskId, "verify-run-2");
    atDryRun.skillRunner.checkRegister.mockImplementation(() => {
      setTimeout(() => {
        deadline.abort(timedOut);
        caller.abort();
      }, 20);
      return new Promise<never>(() => {});
    });
    const dryRunExit = await runPresubmit(atDryRun.run, atDryRun.deps, {
      ...args,
      signal: caller.signal,
    });
    expect(dryRunExit).toEqual({ kind: "proceed" });
    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      sha,
      cause: "deadline",
      runId: "verify-run-2",
    });
  });

  it("a dry run that failed on its own before a late abort rethrows its failure", {
    timeout: 5_000,
  }, async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const h = harness(taskId, "verify-run-1");
    const caller = new AbortController();
    const failure = new Error("actual failure");
    h.skillRunner.checkRegister.mockImplementation(() => {
      // Two microtasks on: after the rejection has passed the deadline race,
      // before the stage reads it.
      queueMicrotask(() => queueMicrotask(() => caller.abort()));
      return Promise.reject(failure);
    });
    await expect(
      runPresubmit(h.run, h.deps, {
        repo,
        branch: BRANCH,
        branchSha: sha,
        identity: IDENTITY,
        fixPass: 0,
        signal: caller.signal,
      }),
    ).rejects.toBe(failure);
    expect(caller.signal.aborted).toBe(true);
    expect(await verdictOf(taskId)).toBeNull();
  });

  it("aborting during the dry run stops it and returns aborted, not the deadline's verdict", {
    timeout: 5_000,
  }, async () => {
    const { taskId, repo } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch();
    const h = harness(taskId, "verify-run-1");
    const warn = vi.spyOn(h.run.log, "warn");
    const controller = new AbortController();
    h.skillRunner.checkRegister.mockImplementation(({ signal }) => {
      setTimeout(() => controller.abort(), 20);
      return new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    });

    const exit = await runPresubmit(h.run, h.deps, {
      repo,
      branch: BRANCH,
      branchSha: sha,
      identity: IDENTITY,
      fixPass: 0,
      signal: controller.signal,
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(exit).toEqual({ kind: "aborted" });
    expect(await verdictOf(taskId)).toBeNull();
    expect(await scratchRefs()).toBe("");
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      "presubmit: the dry run left at its deadline failed",
    );
  });
});
