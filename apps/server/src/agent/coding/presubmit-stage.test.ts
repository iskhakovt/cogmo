import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CancelledFailure } from "@temporalio/common";
import { sql } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { SKILLS_CODING_REPO_NAME } from "../../skills/repo.js";
import type { RegisterDryRun } from "../../skills/runner.js";
import type { SkillDraftRow } from "../../skills/store/drafts.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { identitySecrets, parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { skillSpec } from "../../test/skill-drafts.js";
import {
  type PresubmitDeps,
  presubmitFailure,
  type RunPresubmitArgs,
  runPresubmit,
  scratchRef,
} from "./presubmit-stage.js";
import { type CodingTaskStatus, DrizzleCodingStore } from "./store/index.js";
import { PRESUBMIT_FIX_PASSES, type PresubmitVerdict } from "./types.js";

const execFileP = promisify(execFile);
const git = async (...args: string[]) => (await execFileP("git", args)).stdout.trim();

const BRANCH = "cogmo/abc12345";
const DRAFT = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";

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
async function pushBranch(branch: string): Promise<string> {
  await git("-C", upstream, "checkout", "-q", "-B", branch);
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

/** A task in a repo named `name`, parked at `status` on `BRANCH`. */
async function seed(status: CodingTaskStatus, name: string): Promise<{ taskId: string }> {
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
        authorRunsCode: true,
        verifyInstallCommand: null,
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
  await setBranch(task.id, BRANCH);
  return { taskId: task.id };
}

/** A verifying task that `DRAFT` started, on the skills repo. */
async function seedDraftTask(): Promise<{ taskId: string; branch: string }> {
  const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
  const branch = `draft/${taskId}`;
  await setBranch(taskId, branch);
  await db.execute(
    sql`UPDATE coding_tasks SET trigger_source = 'skill_draft', trigger_ref = ${DRAFT}, idempotency_key = 'k' WHERE id = ${taskId}`,
  );
  return { taskId, branch };
}

/** The task's worktree branch, which the stage fetches. */
async function setBranch(taskId: string, branch: string): Promise<void> {
  const assignment = JSON.stringify({ type: "host-path", branch, worktreePath: "/worktrees/t" });
  await db.execute(
    sql`UPDATE coding_tasks SET worktree_assignment = ${assignment}::jsonb WHERE id = ${taskId}`,
  );
}

/** Stamps `token` as the task's claimant, as the verify run's claim does. */
async function claimAs(taskId: string, token: string): Promise<void> {
  await db.execute(sql`UPDATE coding_tasks SET claimed_by_run_id = ${token} WHERE id = ${taskId}`);
}

/** The verify run `token`'s pre-submit over the task, its watch's poll an hour unless given. */
function harness(taskId: string, token: string) {
  const skillRunner = mock<PresubmitDeps["skillRunner"]>();
  const draftStore = mock<PresubmitDeps["draftStore"]>();
  const deps = {
    runInTx: tx,
    store,
    owedEvents: { record: vi.fn(async () => []) },
    relay: { wake: vi.fn(async () => undefined) },
    secretsStore: identitySecrets(),
    presubmit: { skillRunner, draftStore, skillsRepoPath: bare, releaseVersion: "2.17.0" },
  };
  const judge = async (
    args: Omit<RunPresubmitArgs, "taskId" | "token">,
    bounds: { cancellation?: AbortSignal; intervalMs?: number; attempt?: number } = {},
  ) => {
    await claimAs(taskId, token);
    return runPresubmit(
      deps,
      { ...args, taskId, token },
      {
        cancellation: bounds.cancellation ?? new AbortController().signal,
        intervalMs: bounds.intervalMs ?? 3_600_000,
      },
      bounds.attempt ?? 1,
    );
  };
  return { deps, skillRunner, draftStore, judge };
}

const verdictOf = async (taskId: string) =>
  (await tx((trx) => store.getTask(trx, taskId)))?.presubmitVerdict ?? null;
const scratchRefs = () => git("-C", bare, "for-each-ref", "refs/cogmo-presubmit/");

describe("runPresubmit", () => {
  it("proceeds on another repo than the skills repo with no dry run", async () => {
    const { taskId } = await seed("verifying", "cogmo");
    const h = harness(taskId, "verify-run-1");

    expect(await h.judge({ branchSha: "a".repeat(40), fixPass: 0 })).toEqual(ok("proceed"));

    expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
    expect(await verdictOf(taskId)).toBeNull();
  });

  it("dry-runs the fetched tip and records the verdict under the run's token, the scratch ref gone", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    const refused: RegisterDryRun = {
      kind: "refused",
      sha,
      findings: ["ruff: skills/echo/skill.py:1:1: E501"],
    };
    h.skillRunner.checkRegister.mockResolvedValue(refused);

    expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(ok("hand_back"));

    expect(h.skillRunner.checkRegister).toHaveBeenCalledWith({
      sha,
      approved: null,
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

  it("holds a skill draft's commit to the manifest its owner approved", async () => {
    const { taskId, branch } = await seedDraftTask();
    const sha = await pushBranch(branch);
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "auto" });
    const spec = skillSpec();
    h.draftStore.getDraft.mockResolvedValue(mock<SkillDraftRow>({ spec }));

    expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(ok("proceed"));

    expect(h.draftStore.getDraft).toHaveBeenCalledWith(expect.anything(), DRAFT);
    expect(h.skillRunner.checkRegister).toHaveBeenCalledWith(
      expect.objectContaining({ sha, approved: spec.manifest }),
    );
  });

  it("judges no draft's commit without the draft", async () => {
    const { taskId } = await seedDraftTask();
    const h = harness(taskId, "verify-run-1");
    h.draftStore.getDraft.mockResolvedValue(undefined);

    await expect(h.judge({ branchSha: "a".repeat(40), fixPass: 0 })).rejects.toThrow(
      /has no skill draft/,
    );
    expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
  });

  it("a re-run after its own write decides on the stored verdict with no second dry run; a later run judges afresh", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const args = { branchSha: sha, fixPass: 0 };
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "notify" });

    expect(await h.judge(args)).toEqual(ok("proceed"));
    const stored = await verdictOf(taskId);
    expect(await h.judge(args)).toEqual(ok("proceed"));

    expect(h.skillRunner.checkRegister).toHaveBeenCalledTimes(1);
    expect(await verdictOf(taskId)).toEqual(stored);

    const later = harness(taskId, "verify-run-2");
    later.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "auto" });
    await later.judge(args);
    expect(later.skillRunner.checkRegister).toHaveBeenCalledTimes(1);
    expect(await verdictOf(taskId)).toMatchObject({ runId: "verify-run-2", riskTier: "auto" });
  });

  it("judges nothing when another push moved the branch, or the fetch fails", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");

    expect(await h.judge({ branchSha: "c".repeat(40), fixPass: 0 })).toEqual(ok("proceed"));
    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      sha,
      cause: "branch_moved",
    });

    const fresh = harness(taskId, "verify-run-2");
    // A name long enough that git's error passes the verdict's 400 code points.
    await setBranch(taskId, `cogmo/missing-${"😀".repeat(300)}`);
    expect(await fresh.judge({ branchSha: sha, fixPass: 0 })).toEqual(ok("proceed"));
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

  it("judges nothing at the deadline, and throws on any other dry-run failure", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const args = { branchSha: sha, fixPass: 0 };
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockImplementation(async ({ signal }) => {
      deadline.abort(new DOMException("signal timed out", "TimeoutError"));
      throw signal.reason;
    });

    await h.judge(args);
    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      sha,
      cause: "deadline",
      detail: "signal timed out",
    });

    vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    const broken = harness(taskId, "verify-run-2");
    broken.skillRunner.checkRegister.mockRejectedValue(new Error("a bug"));
    await expect(broken.judge(args)).rejects.toThrow("a bug");
    expect(await verdictOf(taskId)).toMatchObject({ runId: "verify-run-1" });
    expect(await scratchRefs()).toBe("");

    // A deadline that passes during the fetch leaves no sha to name.
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    const late = harness(taskId, "verify-run-3");
    await late.judge(args);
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
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    const deadline = stageDeadline();
    h.skillRunner.checkRegister.mockImplementation(() => {
      deadline.expire();
      return new Promise<never>(() => {});
    });

    expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(ok("proceed"));

    expect(await verdictOf(taskId)).toMatchObject({
      kind: "unavailable",
      sha,
      cause: "deadline",
      detail: "signal timed out",
      runId: "verify-run-1",
    });
    expect(await scratchRefs()).toBe("");
  });

  it.each([
    { name: "fails on its own", settle: (_signal: AbortSignal) => new Error("create gave up") },
    { name: "honours its deadline", settle: (signal: AbortSignal) => signal.reason },
  ])(
    "a dry run that settles past its deadline and $name changes no verdict",
    {
      timeout: 5_000,
    },
    async ({ settle }) => {
      const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
      const sha = await pushBranch(BRANCH);
      const late = Promise.withResolvers<RegisterDryRun>();
      const h = harness(taskId, "verify-run-1");
      const deadline = stageDeadline();
      let given: AbortSignal | undefined;
      h.skillRunner.checkRegister.mockImplementation(({ signal }) => {
        deadline.expire();
        given = signal;
        return late.promise;
      });

      await h.judge({ branchSha: sha, fixPass: 0 });
      const recorded = await verdictOf(taskId);
      const signal = expectDefined(given, "the dry run's signal");
      expect(signal.aborted).toBe(true);
      // A late rejection the stage left unobserved would fail the run.
      late.reject(settle(signal));
      await new Promise((resolve) => setImmediate(resolve));

      expect(recorded).toMatchObject({ kind: "unavailable", cause: "deadline" });
      expect(await verdictOf(taskId)).toEqual(recorded);
    },
  );

  it("a scratch ref that will not delete leaves the verdict recorded", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    const ref = scratchRef({ taskId, token: "verify-run-1", fixPass: 0, branchSha: sha }, 1);
    h.skillRunner.checkRegister.mockImplementation(async () => {
      // Another writer's lock on the ref, which `update-ref -d` cannot take.
      await writeFile(join(bare, `${ref}.lock`), "");
      return { kind: "passed", sha, riskTier: "notify" };
    });

    expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(ok("proceed"));

    expect(await verdictOf(taskId)).toMatchObject({ kind: "passed", runId: "verify-run-1" });
    expect(await git("-C", bare, "rev-parse", ref)).toBe(sha);
  });

  it("two overlapping attempts both return the verdict that landed first, each on its own scratch ref", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    const first = Promise.withResolvers<RegisterDryRun>();
    const second = Promise.withResolvers<RegisterDryRun>();
    const judging = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    const refs: string[][] = [];
    h.skillRunner.checkRegister
      .mockImplementationOnce(async () => {
        refs.push((await scratchRefs()).split("\n"));
        judging[0].resolve();
        return first.promise;
      })
      .mockImplementationOnce(async () => {
        refs.push((await scratchRefs()).split("\n"));
        judging[1].resolve();
        return second.promise;
      });

    // Attempt 1 judges and stalls before its write; attempt 2 starts beside it.
    const stalled = h.judge({ branchSha: sha, fixPass: 0 }, { attempt: 1 });
    await judging[0].promise;
    const retry = h.judge({ branchSha: sha, fixPass: 0 }, { attempt: 2 });
    await judging[1].promise;
    second.resolve({ kind: "passed", sha, riskTier: "notify" });
    expect(await retry).toEqual(ok("proceed"));
    first.resolve({ kind: "refused", sha, findings: ["ruff: E501"] });

    expect(await stalled).toEqual(ok("proceed"));
    expect(await verdictOf(taskId)).toMatchObject({ kind: "passed", runId: "verify-run-1" });
    const key = { taskId, token: "verify-run-1", fixPass: 0, branchSha: sha };
    expect(refs[1]?.filter((line) => line.endsWith(scratchRef(key, 1)))).toHaveLength(1);
    expect(refs[1]?.filter((line) => line.endsWith(scratchRef(key, 2)))).toHaveLength(1);
    expect(await scratchRefs()).toBe("");
  });

  it("a stalled attempt of an earlier pass removes only its own scratch ref", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const earlier = harness(taskId, "verify-run-0");
    const later = harness(taskId, "verify-run-1");
    const released = Promise.withResolvers<RegisterDryRun>();
    const judging = Promise.withResolvers<void>();
    earlier.skillRunner.checkRegister.mockImplementationOnce(async () => {
      judging.resolve();
      return released.promise;
    });
    let seen = "";
    const laterKey = { taskId, token: "verify-run-1", fixPass: 1, branchSha: sha };

    // Pass 0's attempt 1 stalls in its dry run; pass 1's attempt 1 starts.
    const stalled = earlier.judge({ branchSha: sha, fixPass: 0 }, { attempt: 1 });
    await judging.promise;
    later.skillRunner.checkRegister.mockImplementationOnce(async () => {
      // Pass 0's attempt ends now, its cleanup running while pass 1 judges.
      released.resolve({ kind: "passed", sha, riskTier: "notify" });
      await stalled;
      seen = await scratchRefs();
      return { kind: "passed", sha, riskTier: "notify" };
    });

    expect(await later.judge({ branchSha: sha, fixPass: 1 }, { attempt: 1 })).toEqual(
      ok("proceed"),
    );
    expect(seen).toContain(scratchRef(laterKey, 1));
    expect(await verdictOf(taskId)).toMatchObject({ kind: "passed", runId: "verify-run-1" });
  });

  it("two runs at the same pass and attempt fetch to two scratch refs", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const first = harness(taskId, "verify-run-1");
    const second = harness(taskId, "verify-run-2");
    const released = Promise.withResolvers<RegisterDryRun>();
    const judging = Promise.withResolvers<void>();
    first.skillRunner.checkRegister.mockImplementationOnce(async () => {
      judging.resolve();
      return released.promise;
    });
    let seen = "";
    const key = (token: string) => ({ taskId, token, fixPass: 0, branchSha: sha });

    // The first run's attempt 1 stalls in its dry run; a successor's attempt 1 starts.
    const stalled = first.judge({ branchSha: sha, fixPass: 0 }, { attempt: 1 });
    await judging.promise;
    second.skillRunner.checkRegister.mockImplementationOnce(async () => {
      seen = await scratchRefs();
      released.resolve({ kind: "passed", sha, riskTier: "notify" });
      await stalled;
      return { kind: "passed", sha, riskTier: "notify" };
    });

    expect(await second.judge({ branchSha: sha, fixPass: 0 }, { attempt: 1 })).toEqual(
      ok("proceed"),
    );
    const refs = seen.split("\n");
    expect(refs).toHaveLength(2);
    expect(refs.filter((line) => line.endsWith(scratchRef(key("verify-run-1"), 1)))).toHaveLength(
      1,
    );
    expect(refs.filter((line) => line.endsWith(scratchRef(key("verify-run-2"), 1)))).toHaveLength(
      1,
    );
    expect(await scratchRefs()).toBe("");
  });

  it("fetches beside a scratch ref a released build left at the task's old name", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    // As a released build's fetch leaves it when its ref delete fails.
    await git("-C", bare, "fetch", "-q", upstream, `+${BRANCH}:refs/cogmo-presubmit/${taskId}`);
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "notify" });

    expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(ok("proceed"));

    expect(h.skillRunner.checkRegister).toHaveBeenCalledTimes(1);
    expect(await verdictOf(taskId)).toMatchObject({ kind: "passed" });
  });

  it("a refusal with no pass left fails, its findings cut at 8 KiB at a finding boundary", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    const findings = Array.from(
      { length: 100 },
      (_, i) => `ruff: skills/echo/skill.py:${i + 1}:1: E501 ${"é".repeat(150)}`,
    );
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "refused", sha, findings });

    expect(await h.judge({ branchSha: sha, fixPass: PRESUBMIT_FIX_PASSES })).toEqual(ok("fail"));

    const failure = presubmitFailure(await verdictOf(taskId));
    expect(failure.reason).toBe("presubmit_refused");
    const lines = failure.detail.split("\n");
    const kept = lines.slice(0, -1);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(findings.slice(0, kept.length));
    expect(lines.at(-1)).toBe(`[${findings.length - kept.length} more findings]`);
    expect(Buffer.byteLength(failure.detail)).toBeLessThanOrEqual(8 * 1024);
    const withOneMore = [...findings.slice(0, kept.length + 1), "[0 more findings]"].join("\n");
    expect(Buffer.byteLength(withOneMore)).toBeGreaterThan(8 * 1024);
  });

  it.each([0, 1])(
    "a refusal at pass %i, keyed to the run and pass, is handed back",
    async (fixPass) => {
      const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
      const sha = await pushBranch(BRANCH);
      const h = harness(taskId, "verify-run-1");
      const findings = ["ruff: skills/echo/skill.py:1:1: E501"];
      h.skillRunner.checkRegister.mockResolvedValue({ kind: "refused", sha, findings });

      expect(await h.judge({ branchSha: sha, fixPass })).toEqual(ok("hand_back"));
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
      await claimAs(taskId, earlier.runId);
      await tx((trx) => store.setTaskPresubmitVerdict(trx, taskId, earlier));
      return earlier;
    }

    it("for the same tip and release fails with no dry run or write", async () => {
      const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
      const sha = await pushBranch(BRANCH);
      const earlier = await storeEarlierRefusal(taskId, sha, "2.17.0");
      const h = harness(taskId, "verify-run-1");

      expect(await h.judge({ branchSha: sha, fixPass: 1 })).toEqual(ok("fail"));

      expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
      expect(await verdictOf(taskId)).toEqual(earlier);
      expect(presubmitFailure(earlier)).toEqual({
        reason: "presubmit_refused",
        detail: "ruff: E501",
      });
      expect(await scratchRefs()).toBe("");
    });

    it.each([
      { name: "a new release", release: "2.16.0", tip: (sha: string) => sha },
      { name: "a moved tip", release: "2.17.0", tip: () => "d".repeat(40) },
    ])("under $name gets a fresh dry run", async ({ release, tip }) => {
      const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
      const sha = await pushBranch(BRANCH);
      await storeEarlierRefusal(taskId, tip(sha), release);
      const h = harness(taskId, "verify-run-1");
      h.skillRunner.checkRegister.mockResolvedValue({ kind: "passed", sha, riskTier: "auto" });

      expect(await h.judge({ branchSha: sha, fixPass: 1 })).toEqual(ok("proceed"));

      expect(h.skillRunner.checkRegister).toHaveBeenCalledTimes(1);
      expect(await verdictOf(taskId)).toMatchObject({
        kind: "passed",
        runId: "verify-run-1",
        fixPass: 1,
      });
    });
  });

  it.each([null, "f".repeat(40)])(
    "a stored moved base (live sha %s) proceeds with no dry run, and is no failure",
    async (liveGitSha) => {
      const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
      const sha = await pushBranch(BRANCH);
      const moved: PresubmitVerdict = {
        kind: "base_moved",
        sha,
        liveGitSha,
        runId: "verify-run-1",
        fixPass: 0,
        checkedAt: "2026-08-20T00:01:30.000Z",
        releaseVersion: "2.17.0",
      };
      const h = harness(taskId, "verify-run-1");
      await claimAs(taskId, moved.runId);
      await tx((trx) => store.setTaskPresubmitVerdict(trx, taskId, moved));

      expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(ok("proceed"));

      expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
      expect(await verdictOf(taskId)).toEqual(moved);
      expect(() => presubmitFailure(moved)).toThrow("decided on base_moved");
    },
  );

  it("a stale base fails, its failure naming both shas", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const mainSha = "e".repeat(40);
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockResolvedValue({ kind: "stale_base", sha, mainSha });

    expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(ok("fail"));

    expect(presubmitFailure(await verdictOf(taskId))).toEqual({
      reason: "presubmit_stale_base",
      detail: `main is at ${mainSha}, and the pushed tip ${sha} does not contain it. Merge main into the branch and register it by hand.`,
    });
  });

  it("a task the run no longer holds on entry gets no dry run and no verdict", async () => {
    const { taskId } = await seed("pushed", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");

    expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(
      err({ kind: "left", via: "moved", status: "pushed" }),
    );

    expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
    expect(await verdictOf(taskId)).toBeNull();
  });

  it("a Cancel during the dry run leaves the cancelled row as it is", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockImplementation(async () => {
      await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));
      return { kind: "passed", sha, riskTier: "notify" };
    });

    expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(
      err({ kind: "left", via: "ended", status: "cancelled" }),
    );
    expect(await verdictOf(taskId)).toBeNull();
  });

  it("the watch stops a dry run the task left within its poll", { timeout: 5_000 }, async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    h.skillRunner.checkRegister.mockImplementation(async ({ signal }) => {
      await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));
      return new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    });

    expect(await h.judge({ branchSha: sha, fixPass: 0 }, { intervalMs: 20 })).toEqual(
      err({ kind: "left", via: "ended", status: "cancelled" }),
    );
    expect(await verdictOf(taskId)).toBeNull();
    expect(await scratchRefs()).toBe("");
  });

  it("a cancellation before the stage judges throws it, with no dry run and no verdict", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");

    await expect(
      h.judge({ branchSha: sha, fixPass: 0 }, { cancellation: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(CancelledFailure);

    expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
    expect(await verdictOf(taskId)).toBeNull();
    expect(await scratchRefs()).toBe("");
  });

  it("a cancellation during the dry run stops it and throws, not the deadline's verdict", {
    timeout: 5_000,
  }, async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    const controller = new AbortController();
    h.skillRunner.checkRegister.mockImplementation(({ signal }) => {
      setTimeout(() => controller.abort(), 20);
      return new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    });

    await expect(
      h.judge({ branchSha: sha, fixPass: 0 }, { cancellation: controller.signal }),
    ).rejects.toBeInstanceOf(CancelledFailure);
    await new Promise((resolve) => setImmediate(resolve));

    expect(await verdictOf(taskId)).toBeNull();
    expect(await scratchRefs()).toBe("");
  });

  it("a missing GitHub identity fails the task credentials_unavailable", async () => {
    const { taskId } = await seed("verifying", SKILLS_CODING_REPO_NAME);
    const sha = await pushBranch(BRANCH);
    const h = harness(taskId, "verify-run-1");
    h.deps.secretsStore.getSecret.mockResolvedValue(undefined);

    expect(await h.judge({ branchSha: sha, fixPass: 0 })).toEqual(
      err({ kind: "recorded", reason: "credentials_unavailable" }),
    );
    expect(h.skillRunner.checkRegister).not.toHaveBeenCalled();
  });
});

describe("presubmitFailure", () => {
  it("throws for a verdict a failing decision never rests on", () => {
    expect(() => presubmitFailure(null)).toThrow(/no verdict/);
    expect(() =>
      presubmitFailure({ ...REFUSED_KEY, kind: "passed", sha: "b".repeat(40), riskTier: "auto" }),
    ).toThrow(/passed/);
  });
});

const REFUSED_KEY = {
  runId: "verify-run-1",
  fixPass: 0,
  checkedAt: "2026-08-20T00:01:30.000Z",
  releaseVersion: "dev",
} as const;
