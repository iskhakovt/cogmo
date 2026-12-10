import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestError } from "@octokit/request-error";
import { ApplicationFailure } from "@temporalio/common";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { expectOk } from "../../test/assertions.js";
import { parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { sha256 } from "../../util/canonical-json.js";
import {
  type CleanupOrphanRunBranchesDeps,
  createRunBranchSweepActivities,
  runBranchSweepCronFunction,
  runBranchSweepRepoFunction,
} from "./cleanup-orphan-run-branches.js";
import { type CodingRepoRow, type CodingTaskRow, DrizzleCodingStore } from "./store/index.js";

vi.mock("../../temporal/heartbeat.js", () => ({
  heartbeating: <T>(work: (signal: AbortSignal) => Promise<T>) =>
    work(new AbortController().signal),
}));

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleCodingStore;
let baseDir: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleCodingStore();
  baseDir = mkdtempSync(join(tmpdir(), "cogmo-sweep-test-"));
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  rmSync(baseDir, { recursive: true, force: true });
  await close();
});

const validIdentity = JSON.stringify({
  pat: "ghp_test",
  sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
  sshPublicKey: "ssh-ed25519 AAAA",
  login: "cogmo-bot",
  id: "12345",
});

async function seedRepo(): Promise<CodingRepoRow> {
  return tx((trx) =>
    store
      .insertRepo(trx, {
        name: "example",
        localPath: `${baseDir}/repo`,
        defaultBranch: "main",
        remoteUrl: "https://github.com/owner/example.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        taskTokenBudget: 100_000,
        taskWallTimeSeconds: 60,
        maxConcurrentTasks: 1,
      })
      .then(expectOk),
  );
}

async function insertTaskWithStatus(
  repoId: string,
  status: CodingTaskRow["status"],
): Promise<CodingTaskRow> {
  const t = await tx((trx) =>
    store.insertTask(trx, {
      repoId,
      goal: "x",
      triggerSource: "user",
      backend: "claude",
    }),
  );
  if (status !== "queued") await parkCodingTaskAt(tx, store, t.id, status);
  return t;
}

function fakeSecretsStore(): SecretsStore {
  const m = mock<SecretsStore>();
  m.getSecret.mockResolvedValue(validIdentity);
  return m;
}

interface OctokitFake {
  listMatchingRefs: ReturnType<typeof vi.fn>;
  deleteRef: ReturnType<typeof vi.fn>;
  paginate: ReturnType<typeof vi.fn>;
}

function fakeOctokit(refs: string[]): { factory: () => unknown; calls: OctokitFake } {
  const refData = refs.map((ref) => ({ ref }));
  const calls: OctokitFake = {
    listMatchingRefs: vi.fn(async () => ({ data: refData })),
    deleteRef: vi.fn(async () => ({ status: 204 })),
    // `octokit.paginate(method, params)` walks all pages and returns the
    // flat array. The fake's `listMatchingRefs` returns a single page so
    // paginate just unwraps `data`.
    paginate: vi.fn(async () => refData),
  };
  return {
    factory: () =>
      ({
        git: { listMatchingRefs: calls.listMatchingRefs, deleteRef: calls.deleteRef },
        paginate: calls.paginate,
      }) as never,
    calls,
  };
}

const REMOTE_DIGEST_KEY = new Uint8Array(32).fill(7);

function sweepDeps(oct: { factory: () => unknown }): CleanupOrphanRunBranchesDeps {
  return {
    runInTx: tx,
    store,
    secretsStore: fakeSecretsStore(),
    remoteDigestKey: REMOTE_DIGEST_KEY,
    octokitFactory: oct.factory as never,
  };
}

function githubError(status: number, headers: Record<string, string>): RequestError {
  return new RequestError(`simulated ${status}`, status, {
    request: { method: "DELETE", url: "https://api.github.com/", headers: {} },
    response: { status, url: "https://api.github.com/", headers, data: {} },
  });
}

/** The `ApplicationFailure` `resultActivity` throws: its type, and whether it is retried. */
async function failureOf(run: Promise<unknown>): Promise<{ type: unknown; nonRetryable: unknown }> {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ApplicationFailure);
  if (!(error instanceof ApplicationFailure)) throw new Error("not an ApplicationFailure");
  return { type: error.type, nonRetryable: error.nonRetryable };
}

function missingIdentity(deps: CleanupOrphanRunBranchesDeps): CleanupOrphanRunBranchesDeps {
  const secretsStore = mock<SecretsStore>();
  secretsStore.getSecret.mockResolvedValue(undefined);
  return { ...deps, secretsStore };
}

const EIGHT_DAYS_MS = 8 * 24 * 3600 * 1000;

async function backdate(taskIds: string[], createdAt: Date, planApprovedAt: Date | null) {
  for (const id of taskIds) {
    await db.execute(
      sql`UPDATE coding_tasks SET created_at = ${createdAt}, plan_approved_at = ${planApprovedAt} WHERE id = ${id}`,
    );
  }
}

async function planRunBranchSweep(deps: CleanupOrphanRunBranchesDeps, repoId: string) {
  const outcome = await createRunBranchSweepActivities(deps).planRunBranchSweep(repoId);
  // Every failure is thrown, so the outcome's error side is empty.
  return outcome.ok ? outcome.value : outcome.error;
}

/** A delete against the repo's remote as a plan of it reads now, unless `remoteDigest` is given. */
async function deleteRunBranch(
  deps: CleanupOrphanRunBranchesDeps,
  args: { repoId: string; taskId: string; remoteDigest?: string },
) {
  const plan = await planRunBranchSweep(sweepDeps(fakeOctokit([])), args.repoId);
  const remoteDigest = args.remoteDigest ?? (plan.kind === "planned" ? plan.remoteDigest : "none");
  return createRunBranchSweepActivities(deps).deleteRunBranch({ ...args, remoteDigest });
}

describe("run-branch sweep functions", () => {
  it("are a weekly cron and a per-repo sweep on one lane, two at a time", () => {
    expect(runBranchSweepCronFunction).toMatchObject({
      id: "coding-orphan-run-branch-sweep-cron",
      workflowType: "runBranchSweepCronWorkflow",
      trigger: null,
      lane: null,
      cron: { schedule: "0 4 * * 0", paused: false },
    });
    expect(runBranchSweepRepoFunction).toMatchObject({
      id: "coding-orphan-run-branch-sweep-repo",
      workflowType: "runBranchSweepRepoWorkflow",
      trigger: "coding/run-branch-sweep/repo",
      lane: { scope: "coding-orphan-run-branch-sweep-repo", limit: 2, key: null },
      cron: null,
    });
  });
});

describe("listRunBranchSweepRepos", () => {
  it("lists every managed repo", async () => {
    const repo = await seedRepo();
    const { listRunBranchSweepRepos } = createRunBranchSweepActivities(sweepDeps(fakeOctokit([])));

    expect(await listRunBranchSweepRepos()).toEqual([repo.id]);
  });

  it("finds nothing to sweep where coding is not configured", async () => {
    await seedRepo();
    const activities = createRunBranchSweepActivities(null);

    expect(await activities.listRunBranchSweepRepos()).toEqual([]);
    expect(await activities.planRunBranchSweep("019d0000-0000-7000-8000-000000000099")).toEqual({
      ok: true,
      value: { kind: "repo_gone" },
    });
  });
});

describe("planRunBranchSweep", () => {
  it("judges a ref stale when its task is terminal AND >7d old", async () => {
    const repo = await seedRepo();
    const oldTask = await insertTaskWithStatus(repo.id, "pr_open");
    const eightDaysAgo = new Date(Date.now() - EIGHT_DAYS_MS);
    await backdate([oldTask.id], eightDaysAgo, eightDaysAgo);

    const oct = fakeOctokit([`refs/heads/cogmo/run/${oldTask.id}`]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    // The digest is keyed: a reader of history cannot test a guessed remote against it.
    expect(plan).not.toMatchObject({
      remoteDigest: sha256(JSON.stringify([repo.remoteUrl, repo.identityName])),
    });
    expect(plan).toEqual({
      kind: "planned",
      remoteDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      stale: [oldTask.id],
      skipped: 0,
      deferred: 0,
    });
    expect(oct.calls.deleteRef).not.toHaveBeenCalled();
  });

  it("keeps refs whose task is terminal but younger than 7d (not yet stale)", async () => {
    const repo = await seedRepo();
    // Default `created_at = now()` — within retention window.
    const recentTask = await insertTaskWithStatus(repo.id, "failed");

    const oct = fakeOctokit([`refs/heads/cogmo/run/${recentTask.id}`]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toMatchObject({ kind: "planned", stale: [], skipped: 1 });
  });

  it("keeps a failed task's branch for 7 days from approval, however long the plan waited at the gate", async () => {
    const repo = await seedRepo();
    const task = await insertTaskWithStatus(repo.id, "failed");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    const oneDayAgo = new Date(Date.now() - 24 * 3600 * 1000);
    await backdate([task.id], tenDaysAgo, oneDayAgo);

    const oct = fakeOctokit([`refs/heads/cogmo/run/${task.id}`]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toMatchObject({ kind: "planned", stale: [], skipped: 1 });
  });

  it("judges a failed task's branch stale once 7 days have passed since approval", async () => {
    const repo = await seedRepo();
    const task = await insertTaskWithStatus(repo.id, "failed");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    await backdate([task.id], tenDaysAgo, new Date(Date.now() - EIGHT_DAYS_MS));

    const oct = fakeOctokit([`refs/heads/cogmo/run/${task.id}`]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toMatchObject({ kind: "planned", stale: [task.id], skipped: 0 });
  });

  it("falls back to created_at for a failed task that never reached approval", async () => {
    const repo = await seedRepo();
    // `failed` from `queued`: `plan_approved_at` stays null.
    const task = await insertTaskWithStatus(repo.id, "failed");
    await backdate([task.id], new Date(Date.now() - EIGHT_DAYS_MS), null);
    const row = await tx((trx) => store.getTask(trx, task.id));
    expect(row?.planApprovedAt).toBeNull();

    const oct = fakeOctokit([`refs/heads/cogmo/run/${task.id}`]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toMatchObject({ kind: "planned", stale: [task.id], skipped: 0 });
  });

  it("never judges non-terminal tasks stale regardless of age (user owns stuck approvals)", async () => {
    const repo = await seedRepo();
    const oldNonTerminal = await insertTaskWithStatus(repo.id, "awaiting_approval");
    await backdate([oldNonTerminal.id], new Date(Date.now() - 10 * 24 * 3600 * 1000), null);

    const oct = fakeOctokit([`refs/heads/cogmo/run/${oldNonTerminal.id}`]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toMatchObject({ kind: "planned", stale: [], skipped: 1 });
  });

  it("judges refs with no matching task row stale (foreign or DB-deleted)", async () => {
    const repo = await seedRepo();
    const orphanRef = "019d0000-0000-7000-8000-000000000abc";

    const oct = fakeOctokit([`refs/heads/cogmo/run/${orphanRef}`]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toMatchObject({ kind: "planned", stale: [orphanRef], skipped: 0 });
  });

  it("keeps a ref whose suffix is no task id, counted and not named", async () => {
    const repo = await seedRepo();
    const orphanRef = "019d0000-0000-7000-8000-000000000abc";

    const oct = fakeOctokit([
      "refs/heads/cogmo/run/feature-x",
      `refs/heads/cogmo/run/${orphanRef}`,
    ]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toMatchObject({ kind: "planned", stale: [orphanRef], skipped: 1, deferred: 0 });
    expect(JSON.stringify(plan)).not.toContain("feature-x");
  });

  it("plans nothing when the repo lists no run-branch refs", async () => {
    const repo = await seedRepo();
    const oct = fakeOctokit([]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toMatchObject({ kind: "planned", stale: [], skipped: 0 });
  });

  it("plans at most 500 deletes, oldest first, and defers the rest to the next run", async () => {
    const repo = await seedRepo();
    // No task rows: every ref is stale. Ids sort as UUIDv7s do, by age.
    const ids = Array.from(
      { length: 503 },
      (_, i) => `019d0000-0000-7000-8000-${String(i).padStart(12, "0")}`,
    );
    const oct = fakeOctokit(ids.toReversed().map((id) => `refs/heads/cogmo/run/${id}`));

    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toMatchObject({ kind: "planned", stale: ids.slice(0, 500), deferred: 3 });
  });

  it("fails without retry when the repo's identity is missing", async () => {
    const repo = await seedRepo();
    const oct = fakeOctokit([]);

    expect(
      await failureOf(
        createRunBranchSweepActivities(missingIdentity(sweepDeps(oct))).planRunBranchSweep(repo.id),
      ),
    ).toEqual({ type: "identity_unavailable", nonRetryable: true });
    expect(oct.calls.paginate).not.toHaveBeenCalled();
  });

  it.each([
    [401, {}, "github_rejected", true],
    [404, {}, "github_rejected", true],
    [403, {}, "github_rejected", true],
    [403, { "retry-after": "60" }, "github_unavailable", false],
    [403, { "x-ratelimit-remaining": "0" }, "github_unavailable", false],
    [429, {}, "github_unavailable", false],
    [502, {}, "github_unavailable", false],
  ])(
    "fails a listing GitHub answers %i (%o) as %s, retried unless %s",
    async (status, headers, type, nonRetryable) => {
      const repo = await seedRepo();
      const oct = fakeOctokit([]);
      oct.calls.paginate.mockRejectedValue(githubError(status, headers));

      expect(
        await failureOf(createRunBranchSweepActivities(sweepDeps(oct)).planRunBranchSweep(repo.id)),
      ).toEqual({ type, nonRetryable });
    },
  );

  it("retries a listing that fails on the network", async () => {
    const repo = await seedRepo();
    const oct = fakeOctokit([]);
    oct.calls.paginate.mockRejectedValue(new TypeError("fetch failed"));

    expect(
      await failureOf(createRunBranchSweepActivities(sweepDeps(oct)).planRunBranchSweep(repo.id)),
    ).toEqual({ type: "github_unavailable", nonRetryable: false });
  });

  it("returns repo_gone when the repo row was deleted between fan-out and sweep", async () => {
    // The cron lists the repos; one could be deleted before its sweep runs.
    // The sweep must return, not throw and fail the run.
    const oct = fakeOctokit([]);
    const plan = await planRunBranchSweep(sweepDeps(oct), "019d0000-0000-7000-8000-000000000099");

    expect(plan).toEqual({ kind: "repo_gone" });
    // Never reached the GitHub side.
    expect(oct.calls.paginate).not.toHaveBeenCalled();
  });

  it("returns unparseable_remote when the repo's remote URL is unparseable", async () => {
    // A malformed remoteUrl (e.g. someone hand-edited `coding_repos` to a
    // local path) means parseRemoteUrl returns null. The sweep must not
    // try to call GitHub.
    const repo = await tx((trx) =>
      store
        .insertRepo(trx, {
          name: "broken",
          localPath: `${baseDir}/broken-repo`,
          defaultBranch: "main",
          // Not a recognisable GitHub remote shape.
          remoteUrl: "not-a-url-at-all",
          devcontainer: null,
          allowedBackends: ["claude"],
          verifyCommand: "true",
          taskTokenBudget: 100_000,
          taskWallTimeSeconds: 60,
          maxConcurrentTasks: 1,
        })
        .then(expectOk),
    );

    const oct = fakeOctokit([]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);

    expect(plan).toEqual({ kind: "unparseable_remote" });
    expect(oct.calls.paginate).not.toHaveBeenCalled();
  });
});

describe("deleteRunBranch", () => {
  it("deletes the task's run branch on the remote", async () => {
    const repo = await seedRepo();
    const taskId = "019d0000-0000-7000-8000-000000000abc";
    const oct = fakeOctokit([]);

    expect(await deleteRunBranch(sweepDeps(oct), { repoId: repo.id, taskId })).toEqual({
      ok: true,
      value: { kind: "deleted" },
    });

    expect(oct.calls.deleteRef).toHaveBeenCalledExactlyOnceWith({
      owner: "owner",
      repo: "example",
      ref: `heads/cogmo/run/${taskId}`,
    });
  });

  it.each([404, 422])("treats GitHub's %i as 'ref already gone'", async (status) => {
    // GitHub returns 422 when you try to delete a ref that doesn't exist;
    // some setups return 404. Either way the ref is gone, which is what we
    // wanted, so the delete succeeds.
    const repo = await seedRepo();
    const oct = fakeOctokit([]);
    oct.calls.deleteRef.mockRejectedValue(
      new RequestError("Reference does not exist", status, {
        request: { method: "DELETE", url: "https://api.github.com/...", headers: {} },
      }),
    );

    await expect(
      deleteRunBranch(sweepDeps(oct), { repoId: repo.id, taskId: "t" }),
    ).resolves.toEqual({ ok: true, value: { kind: "deleted" } });
  });

  it("fails without retry when GitHub rejects the delete", async () => {
    const repo = await seedRepo();
    const oct = fakeOctokit([]);
    oct.calls.deleteRef.mockRejectedValue(githubError(403, {}));

    expect(
      await failureOf(deleteRunBranch(sweepDeps(oct), { repoId: repo.id, taskId: "t" })),
    ).toEqual({ type: "github_rejected", nonRetryable: true });
  });

  it("fails for the activity's retries on a 5xx", async () => {
    const repo = await seedRepo();
    const oct = fakeOctokit([]);
    oct.calls.deleteRef.mockRejectedValue(githubError(502, {}));

    expect(
      await failureOf(deleteRunBranch(sweepDeps(oct), { repoId: repo.id, taskId: "t" })),
    ).toEqual({ type: "github_unavailable", nonRetryable: false });
  });

  it("fails without retry when the identity is missing", async () => {
    const repo = await seedRepo();
    const oct = fakeOctokit([]);

    expect(
      await failureOf(
        deleteRunBranch(missingIdentity(sweepDeps(oct)), { repoId: repo.id, taskId: "t" }),
      ),
    ).toEqual({ type: "identity_unavailable", nonRetryable: true });
    expect(oct.calls.deleteRef).not.toHaveBeenCalled();
  });

  it("finds no remote for a repo whose row went after the plan", async () => {
    const oct = fakeOctokit([]);

    expect(
      await deleteRunBranch(sweepDeps(oct), {
        repoId: "019d0000-0000-7000-8000-000000000099",
        taskId: "t",
      }),
    ).toEqual({ ok: true, value: { kind: "repo_gone" } });
    expect(oct.calls.deleteRef).not.toHaveBeenCalled();
  });

  it("deletes nothing where the repo's remote changed after the plan", async () => {
    const repo = await seedRepo();
    const taskId = "019d0000-0000-7000-8000-000000000abc";
    const oct = fakeOctokit([`refs/heads/cogmo/run/${taskId}`]);
    const plan = await planRunBranchSweep(sweepDeps(oct), repo.id);
    if (plan.kind !== "planned") throw new Error(`expected a plan, got ${plan.kind}`);
    expect(JSON.stringify(plan)).not.toContain("github.com");

    await tx((trx) =>
      store.updateRepoRemoteUrl(trx, repo.id, "https://github.com/owner/elsewhere.git"),
    );

    expect(
      await deleteRunBranch(sweepDeps(oct), {
        repoId: repo.id,
        taskId,
        remoteDigest: plan.remoteDigest,
      }),
    ).toEqual({ ok: true, value: { kind: "remote_changed" } });
    expect(oct.calls.deleteRef).not.toHaveBeenCalled();
  });

  it("fails with the kind and status alone, the error's text left to the worker's log", async () => {
    const repo = await seedRepo();
    const oct = fakeOctokit([]);
    oct.calls.deleteRef.mockRejectedValue(githubError(403, {}));

    const thrown = await deleteRunBranch(sweepDeps(oct), { repoId: repo.id, taskId: "t" }).catch(
      (e: unknown) => e,
    );

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toHaveProperty("details", [{ kind: "github_rejected", status: 403 }]);
  });
});
