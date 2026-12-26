import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { draftTipRef } from "../../agent/coding/fetch-task-tip.js";
import { DrizzleCodingStore } from "../../agent/coding/store/index.js";
import { codingRepos } from "../../agent/coding/store/schema.js";
import type { Database, Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { expectDefined } from "../../test/assertions.js";
import { parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  seedDeploy,
  seedDraft,
  seedDraftTask,
  seedPublished,
  seedSkillsRepo,
  seedUser,
} from "../../test/skill-drafts.js";
import { DrizzleSkillDraftStore, type SkillDraftTarget } from "../store/drafts.js";
import { startDraftTask } from "./start-draft-task.js";

const execFileP = promisify(execFile);
const LIVE = new AbortController().signal;

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let owner: string;
let skillsRepoPath: string;
let root: string;
const draftStore = new DrizzleSkillDraftStore();
const codingStore = new DrizzleCodingStore();
const wake = vi.fn(async () => {});

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  root = await mkdtemp(join(tmpdir(), "cogmo-start-draft-"));
  skillsRepoPath = join(root, "skills.git");
  await execFileP("git", ["init", "-q", "--bare", "--initial-branch=main", skillsRepoPath]);
});
beforeEach(async () => {
  owner = await seedUser(db);
});
afterEach(() => truncateAll(db));
afterAll(async () => {
  await close();
  await rm(root, { recursive: true, force: true });
});

const authoring = (findings: string[]): SkillDraftTarget => ({
  state: { status: "authoring", taskId: null, findings },
});
const start = (draftId: string, deps: { sandboxAvailable?: boolean; runInTx?: Transactor } = {}) =>
  startDraftTask(
    {
      runInTx: tx,
      draftStore,
      codingStore,
      secretsStore: mock<SecretsStore>(),
      owedEvents: new DrizzleOwedEventStore(),
      relay: { wake },
      skillsRepoPath,
      sandboxAvailable: true,
      ...deps,
    },
    draftId,
    LIVE,
  );
const read = async (id: string) =>
  expectDefined(await tx((trx) => draftStore.getDraft(trx, id)), "draft");
const tasksOf = async (draftId: string) =>
  Promise.all(
    (await tx((trx) => codingStore.listDraftTaskIds(trx, draftId))).map(async (id) =>
      expectDefined(await tx((trx) => codingStore.getTask(trx, id)), "task"),
    ),
  );

/** A commit the skills repo holds under the task's ref, as an earlier fetch left it. */
async function keptCommit(taskId: string): Promise<string> {
  const git = (...args: string[]) => execFileP("git", ["-C", skillsRepoPath, ...args]);
  const { stdout: tree } = await git("hash-object", "-w", "-t", "tree", "/dev/null");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@cogmo"];
  const { stdout } = await git(...identity, "commit-tree", "-m", "attempt", tree.trim());
  await git("update-ref", draftTipRef(taskId), stdout.trim());
  return stdout.trim();
}

describe("startDraftTask", () => {
  it("admits the first task with no seed, owes its start and counts the attempt", async () => {
    await seedSkillsRepo(tx);
    const { id } = await seedDraft(tx, owner, authoring([]));

    expect(await start(id)).toBe("started");

    const [task, ...others] = await tasksOf(id);
    expect(others).toEqual([]);
    expect(task).toMatchObject({
      status: "queued",
      triggerSource: "skill_draft",
      triggerRef: id,
      idempotencyKey: `skill-draft:${id}:1`,
      seed: null,
      goal: expect.stringContaining("skills/tide-times/"),
    });
    expect(await read(id)).toMatchObject({
      status: "authoring",
      attempt: 1,
      state: { taskId: task?.id, findings: [] },
    });
    expect((await db.select().from(owedEvents)).map(({ event }) => event)).toEqual([
      { name: "coding/task/start", data: { taskId: task?.id } },
    ]);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("repeated after a lost result, starts nothing more", async () => {
    await seedSkillsRepo(tx);
    const { id } = await seedDraft(tx, owner, authoring([]));
    await start(id);

    expect(await start(id)).toBe("stale");

    expect(await tasksOf(id)).toHaveLength(1);
    expect((await read(id)).attempt).toBe(1);
  });

  it("starts the next task from what the draft's latest task published, with the findings", async () => {
    const repoId = await seedSkillsRepo(tx);
    const { id } = await seedDraft(tx, owner, authoring(["the suite failed"]));
    const published = await seedDraftTask(tx, repoId, id, 1);
    await parkCodingTaskAt(tx, codingStore, published, "failed");
    const sha = await keptCommit(published);
    await seedPublished(db, published, sha);
    const bare = await seedDraftTask(tx, repoId, id, 2);
    await parkCodingTaskAt(tx, codingStore, bare, "failed");
    await db.execute("UPDATE skill_drafts SET attempt = 2");

    expect(await start(id)).toBe("started");

    expect((await tasksOf(id)).at(-1)).toMatchObject({
      idempotencyKey: `skill-draft:${id}:3`,
      seed: {
        from: { commitSha: sha, path: "skills/tide-times" },
        findings: "the suite failed",
      },
    });
  });

  it("waits while another task holds the repo's slot", async () => {
    const repoId = await seedSkillsRepo(tx);
    await tx((trx) =>
      codingStore.insertTask(trx, { repoId, goal: "g", triggerSource: "user", backend: "claude" }),
    );
    const { id } = await seedDraft(tx, owner, authoring([]));

    expect(await start(id)).toBe("busy");

    expect(await read(id)).toMatchObject({ status: "authoring", attempt: 0 });
    expect(await tasksOf(id)).toEqual([]);
  });

  it.each([
    ["repo_unconfigured", {}, false],
    ["sandbox_unavailable", { sandboxAvailable: false }, true],
  ] as const)("stops the draft with %s, for Retry to admit again", async (reason, deps, repo) => {
    if (repo) await seedSkillsRepo(tx);
    const { id } = await seedDraft(tx, owner, authoring(["told"]));

    expect(await start(id, deps)).toBe("parked");

    expect(await read(id)).toMatchObject({
      status: "blocked",
      blockedReason: reason,
      parkSeq: 1,
      state: {
        taskId: null,
        retry: { status: "authoring", taskId: null, findings: ["told"] },
        cardPostedAt: null,
      },
    });
  });

  it("stops the draft when the commit it would start from can't be fetched", async () => {
    const repoId = await seedSkillsRepo(tx);
    await db.update(codingRepos).set({ remoteUrl: join(root, "none") });
    const { id } = await seedDraft(tx, owner, authoring([]));
    const published = await seedDraftTask(tx, repoId, id, 1);
    await parkCodingTaskAt(tx, codingStore, published, "failed");
    await seedPublished(db, published, "c".repeat(40));

    expect(await start(id)).toBe("parked");

    expect(await read(id)).toMatchObject({
      blockedReason: "commit_unavailable",
      state: { retry: { status: "authoring", taskId: null } },
    });
  });

  it("stops the draft for good once its name went live", async () => {
    await seedSkillsRepo(tx);
    await seedDeploy(db, "tide-times", "live");
    const { id } = await seedDraft(tx, owner, authoring([]));

    expect(await start(id)).toBe("parked");

    expect(await read(id)).toMatchObject({ blockedReason: "skill_exists", state: { retry: null } });
    expect(await tasksOf(id)).toEqual([]);
  });

  it("starts no task for a draft abandoned after it was read", async () => {
    await seedSkillsRepo(tx);
    const draft = await seedDraft(tx, owner, authoring([]));
    let reads = 0;
    const abandonAfterRead: Transactor = async (cb) => {
      const read = await tx(cb);
      if (reads++ === 0) {
        await tx((trx) =>
          draftStore.transitionDraft(trx, draft, { state: { status: "abandoned" } }),
        );
      }
      return read;
    };

    expect(await start(draft.id, { runInTx: abandonAfterRead })).toBe("stale");

    expect(await tasksOf(draft.id)).toEqual([]);
    expect(await db.select().from(owedEvents)).toEqual([]);
  });
});
