import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Octokit } from "@octokit/rest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSpec } from "../../sandbox/index.js";
import { expectDefined } from "../../test/assertions.js";
import {
  identitySecrets,
  insertCodingTaskAt,
  PARKED_PR_METADATA,
} from "../../test/coding-fixtures.js";
import { hostSession } from "../../test/host-session.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  type CleanCodingLeftoverDeps,
  cleanCodingLeftover,
  LEFTOVER_RETENTION_MS,
} from "./clean-coding-leftover.js";
import type { CodingTaskStatus } from "./store/index.js";
import { DrizzleCodingStore } from "./store/index.js";
import { DrizzleCodingLeftoverStore } from "./store/leftovers.js";
import { codingLeftovers, codingRepos, codingTasks } from "./store/schema.js";

const execFileP = promisify(execFile);
const ENDED = new Date("2026-12-01T00:00:00Z");
const NOW = new Date(ENDED.getTime() + LEFTOVER_RETENTION_MS);
const store = new DrizzleCodingStore();
const leftovers = new DrizzleCodingLeftoverStore();

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let dir: string;
let calls: string[];
let specs: SessionSpec[];

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(() => database.close());
beforeEach(async () => {
  await truncateAll(database.db);
  dir = mkdtempSync(join(tmpdir(), "cogmo-leftover-"));
  calls = [];
  specs = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** An ended task whose clone, cut from its remote, stands where allocation puts it. */
async function endedTask(status: CodingTaskStatus = "failed") {
  const { tx } = database;
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  await execFileP("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  await execFileP("git", ["init", "--quiet", "--initial-branch=main", seed]);
  await execFileP("git", [
    ...["-C", seed, "-c", "user.name=t", "-c", "user.email=t@example.com"],
    ...["-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "init"],
  ]);
  await execFileP("git", ["-C", seed, "push", "--quiet", remote, "main"]);
  const taskId = await insertCodingTaskAt(tx, store, status, {
    type: "host-path",
    branch: "cogmo/t",
    worktreePath: "/placeholder",
  });
  const task = expectDefined(await tx((trx) => store.getTask(trx, taskId)), "task");
  const repo = expectDefined(await tx((trx) => store.getRepoById(trx, task.repoId)), "repo");
  const worktreePath = join(dir, "worktrees", repo.name, taskId);
  await execFileP("git", ["clone", "--quiet", remote, worktreePath]);
  await tx(async (trx) => {
    await trx
      .update(codingTasks)
      .set({ worktreeAssignment: { type: "host-path", branch: "cogmo/t", worktreePath } })
      .where(eq(codingTasks.id, taskId));
    await trx.update(codingRepos).set({ remoteUrl: remote }).where(eq(codingRepos.id, repo.id));
    await leftovers.openForEndedTasks(trx, ENDED);
  });
  return { taskId, worktreePath };
}

function deps(overrides: Partial<CleanCodingLeftoverDeps> = {}): CleanCodingLeftoverDeps {
  return {
    runInTx: database.tx,
    store,
    leftovers,
    secretsStore: identitySecrets(),
    sandbox: {
      ensureImagePresent: async () => {},
      deleteByTaskId: async () => {
        calls.push("reap");
      },
      create: async (spec) => {
        calls.push("create");
        specs.push(spec);
        return {
          ...hostSession({ "/workspace": expectDefined(spec.worktree, "worktree").hostPath }),
          state: { taskId: spec.taskId, containerRowId: "row", dockerId: "docker" },
          exec: vi.fn(),
        };
      },
    },
    devbaseImage: "devbase",
    defaultResourceLimits: { cpus: 1, memory_bytes: 1, pids: 1 },
    worktreesDir: join(dir, "worktrees"),
    askpassBaseDir: join(dir, "askpass"),
    leftoverScratchDir: join(dir, "scratch"),
    githubRequestTimeoutMs: 1_000,
    ...overrides,
  };
}

const clean = (
  taskId: string,
  overrides: Partial<CleanCodingLeftoverDeps> = {},
  signal: AbortSignal = new AbortController().signal,
) => cleanCodingLeftover(deps(overrides), { taskId, now: NOW }, signal);

async function row(taskId: string) {
  const rows = await database.tx((trx) =>
    trx.select().from(codingLeftovers).where(eq(codingLeftovers.taskId, taskId)),
  );
  return expectDefined(rows[0], "leftover row");
}

/** GitHub's answer for the pull request `insertCodingTaskAt` records. */
function pullRequest(pull: { state: "open" | "closed"; closed_at: string | null }) {
  const repo = { full_name: "example/fixture" };
  const get = vi.fn(async () => ({
    data: {
      number: PARKED_PR_METADATA.number,
      ...pull,
      head: { ref: "cogmo/t", repo },
      base: { repo },
    },
  }));
  return { octokitFactory: () => ({ pulls: { get } }) as unknown as Octokit };
}

describe("cleanCodingLeftover", () => {
  it("deletes a clone the remote has all of, with what stands beside it", async () => {
    const { taskId, worktreePath } = await endedTask();
    mkdirSync(`${worktreePath}.verify/tree`, { recursive: true });
    mkdirSync(`${worktreePath}.partial`);

    expect(await clean(taskId)).toBe("removed");

    for (const path of [worktreePath, `${worktreePath}.verify`, `${worktreePath}.partial`]) {
      expect(existsSync(path)).toBe(false);
    }
    expect(await row(taskId)).toMatchObject({
      status: "removed",
      keptReason: null,
      failingSince: null,
      toldAt: null,
    });
    // Read-only, with the task's own containers gone first and its own gone after.
    expect(specs[0]).toMatchObject({
      worktree: { hostPath: worktreePath, readOnly: true },
      dockerSocket: false,
    });
    expect(specs[0]?.homeVolume).toBeUndefined();
    expect(calls).toEqual(["reap", "create", "reap"]);
    expect(existsSync(join(dir, "askpass", taskId))).toBe(false);
  });

  it("keeps a clone with work of its own, and never looks at it again", async () => {
    const { taskId, worktreePath } = await endedTask("cancelled");
    writeFileSync(join(worktreePath, "notes.md"), "found it\n");

    expect(await clean(taskId)).toBe("kept");
    expect(await row(taskId)).toMatchObject({ status: "kept", keptReason: "files" });
    rmSync(join(worktreePath, "notes.md"));
    expect(await clean(taskId)).toBe("settled");
    expect(existsSync(worktreePath)).toBe(true);
  });

  it("leaves the clone of an open pull request, and of one closed less than two weeks ago", async () => {
    const { taskId, worktreePath } = await endedTask("pr_open");
    const lately = new Date(NOW.getTime() - LEFTOVER_RETENTION_MS + 1_000).toISOString();

    expect(await clean(taskId, pullRequest({ state: "open", closed_at: null }))).toBe("not_due");
    expect(await clean(taskId, pullRequest({ state: "closed", closed_at: lately }))).toBe(
      "not_due",
    );
    expect(await row(taskId)).toMatchObject({ status: "waiting", failingSince: null });
    expect(calls).toEqual([]);

    const closed = pullRequest({ state: "closed", closed_at: ENDED.toISOString() });
    expect(await clean(taskId, closed)).toBe("removed");
    expect(existsSync(worktreePath)).toBe(false);
  });

  it("keeps the first failure's time while GitHub can't be asked, and touches nothing", async () => {
    const { taskId, worktreePath } = await endedTask("pr_open");
    const down = {
      octokitFactory: () =>
        ({ pulls: { get: () => Promise.reject(new Error("down")) } }) as unknown as Octokit,
    };

    expect(await clean(taskId, down)).toBe("unknown");
    const later = new Date(NOW.getTime() + 60_000);
    await cleanCodingLeftover(deps(down), { taskId, now: later }, new AbortController().signal);

    expect(await row(taskId)).toMatchObject({
      status: "waiting",
      failingSince: NOW,
      failingReason: "pull_request_unreadable",
      checkedAt: later,
    });
    expect(existsSync(worktreePath)).toBe(true);
  }, 20_000);

  it.each([
    [
      "its containers can't be reaped",
      { deleteByTaskId: () => Promise.reject(new Error("no daemon")) },
    ],
    ["no container can be created", { create: () => Promise.reject(new Error("no daemon")) }],
  ])("deletes nothing when %s", async (_name, broken) => {
    const { taskId, worktreePath } = await endedTask();

    expect(await clean(taskId, { sandbox: { ...deps().sandbox, ...broken } })).toBe("unknown");
    expect(existsSync(worktreePath)).toBe(true);
    expect(await row(taskId)).toMatchObject({
      status: "waiting",
      failingSince: NOW,
      failingReason: "check_failed",
    });
  });

  it("says a clone that isn't there is gone, not that it was proven", async () => {
    const { taskId, worktreePath } = await endedTask();
    rmSync(worktreePath, { recursive: true });
    mkdirSync(`${worktreePath}.partial`);

    expect(await clean(taskId)).toBe("gone");
    expect(await row(taskId)).toMatchObject({ status: "gone", failingSince: null });
    expect(existsSync(`${worktreePath}.partial`)).toBe(false);
    expect(calls).toEqual(["reap"]);
  });

  it("doesn't take a clone it can't read for one that is gone", async () => {
    const { taskId, worktreePath } = await endedTask();
    chmodSync(dirname(worktreePath), 0o600);
    try {
      expect(await clean(taskId)).toBe("unknown");
    } finally {
      chmodSync(dirname(worktreePath), 0o700);
    }

    expect(existsSync(worktreePath)).toBe(true);
    expect(await row(taskId)).toMatchObject({ status: "waiting", failingReason: "path" });
  });

  it("isn't done while part of what it deletes is left", async () => {
    const { taskId, worktreePath } = await endedTask();
    const locked = `${worktreePath}.partial/locked`;
    mkdirSync(`${locked}/dir`, { recursive: true });
    chmodSync(locked, 0o500);
    try {
      expect(await clean(taskId)).toBe("unknown");
    } finally {
      chmodSync(locked, 0o700);
    }

    expect(existsSync(worktreePath)).toBe(true);
    expect(await row(taskId)).toMatchObject({ status: "waiting", failingReason: "delete_failed" });
    expect(await clean(taskId)).toBe("removed");
  });

  it("deletes nothing once it is cancelled, though the proof is done", async () => {
    const { taskId, worktreePath } = await endedTask();
    const cancel = new AbortController();
    let reaps = 0;
    const deleteByTaskId = async () => {
      // The second one takes the proof's own container.
      reaps += 1;
      if (reaps === 2) cancel.abort();
    };

    expect(
      await clean(taskId, { sandbox: { ...deps().sandbox, deleteByTaskId } }, cancel.signal),
    ).toBe("unknown");
    expect(reaps).toBe(2);
    expect(existsSync(worktreePath)).toBe(true);
    expect(await row(taskId)).toMatchObject({ failingReason: "interrupted" });
  });

  it("doesn't take a missing worktrees directory for deleted clones", async () => {
    const { taskId } = await endedTask();
    rmSync(join(dir, "worktrees"), { recursive: true });

    expect(await clean(taskId)).toBe("unknown");
    expect(await row(taskId)).toMatchObject({ status: "waiting" });
  });

  it("deletes nothing outside the worktrees directory, or through a link", async () => {
    const { taskId, worktreePath } = await endedTask();

    expect(await clean(taskId, { worktreesDir: join(dir, "moved") })).toBe("unknown");
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    rmSync(worktreePath, { recursive: true });
    symlinkSync(elsewhere, worktreePath);
    expect(await clean(taskId)).toBe("unknown");
    expect(existsSync(elsewhere)).toBe(true);
  });
});
