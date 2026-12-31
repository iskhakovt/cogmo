import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { GitHubIdentitySchema } from "../../secrets/github.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { bootstrapSkillsRepo, SKILLS_CODING_REPO_NAME } from "../../skills/repo.js";
import type { SkillRunner } from "../../skills/runner.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { expectOk } from "../../test/assertions.js";
import { parkCodingTaskAt, writeAsPlanRun } from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { FIXTURE_DEPLOY_ID, liveRegisterResult } from "../../test/skills-fixtures.js";
import { DrizzleAgentStore } from "../store/index.js";
import { type AutoRegisterSkillDeps, autoRegisterSkill } from "./auto-register-skill.js";
import { DrizzleCodingStore } from "./store/index.js";

const execFileP = promisify(execFile);

type PostRejection = AutoRegisterSkillDeps["postRejection"];

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleCodingStore;
const agentStore = new DrizzleAgentStore();
let baseDir: string;
let bareRepoPath: string;
let upstreamPath: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleCodingStore();
  baseDir = mkdtempSync(join(tmpdir(), "cogmo-auto-register-test-"));
});

beforeEach(async () => {
  // Fresh bare + upstream pair per test so fetch state doesn't bleed.
  bareRepoPath = mkdtempSync(join(baseDir, "skills-bare-"));
  upstreamPath = mkdtempSync(join(baseDir, "skills-upstream-"));
  await bootstrapSkillsRepo({ path: bareRepoPath });

  // Seed an upstream repo with a main commit + a runBranch carrying SKILL.md
  // + skill.py, then point the bare repo's origin at it.
  await execFileP("git", ["init", "--initial-branch=main", upstreamPath]);
  await execFileP("git", ["-C", upstreamPath, "config", "user.email", "test@cogmo"]);
  await execFileP("git", ["-C", upstreamPath, "config", "user.name", "test"]);
  await execFileP("git", ["-C", upstreamPath, "commit", "--allow-empty", "-m", "init"]);
});

afterEach(async () => {
  await truncateAll(db);
  rmSync(bareRepoPath, { recursive: true, force: true });
  rmSync(upstreamPath, { recursive: true, force: true });
});

afterAll(async () => {
  rmSync(baseDir, { recursive: true, force: true });
  await close();
});

// Parse through the schema so a future required-field addition fails here, not silently in resolveGitHubIdentity.
const validIdentity = JSON.stringify(
  GitHubIdentitySchema.parse({
    pat: "ghp_test",
    sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
    sshPublicKey: "ssh-ed25519 AAAA",
    login: "cogmo-bot",
    id: "12345",
  }),
);

function fakeSecretsStore(secret: string | undefined): SecretsStore {
  const m = mock<SecretsStore>();
  m.getSecret.mockResolvedValue(secret);
  return m;
}

async function seedRepoAndTask(
  repoName: string,
  opts: { withWorktreeAssignment?: boolean; conversationId?: string; draftId?: string } = {},
): Promise<{ taskId: string; branch: string }> {
  const repo = await tx((trx) =>
    store
      .insertRepo(trx, {
        name: repoName,
        localPath: bareRepoPath,
        defaultBranch: "main",
        remoteUrl: upstreamPath,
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
  const { draftId } = opts;
  const { row: task } = await tx((trx) =>
    store.insertOrRecoverTask(trx, {
      repoId: repo.id,
      goal: "test",
      triggerSource: draftId === undefined ? "user" : "skill_draft",
      ...(draftId !== undefined && { triggerRef: draftId }),
      idempotencyKey: `task-of-${draftId ?? "user"}`,
      backend: "claude",
      ...(opts.conversationId !== undefined && { conversationId: opts.conversationId }),
    }),
  );
  const branch = `${draftId === undefined ? "cogmo" : "draft"}/${task.id}`;
  if (opts.withWorktreeAssignment !== false) {
    await parkCodingTaskAt(tx, store, task.id, "planning");
    await writeAsPlanRun(tx, store, task.id, {
      worktreeAssignment: {
        type: "host-path",
        branch,
        worktreePath: `/worktrees/skills/${task.id}`,
      },
    });
  }
  return { taskId: task.id, branch };
}

async function seedConversation(): Promise<string> {
  return tx(async (trx) => {
    const user = await agentStore.createUser(trx);
    const profile = await agentStore
      .createProfile(trx, {
        userId: user.id,
        name: "work",
        basePrompt: "",
        model: "m",
        toolSet: [],
      })
      .then(expectOk);
    const conversation = await agentStore.createConversation(trx, {
      userId: user.id,
      profileId: profile.id,
      isPrivate: true,
    });
    return conversation.id;
  });
}

async function pushBranchToUpstream(branch: string): Promise<void> {
  await execFileP("git", ["-C", upstreamPath, "checkout", "-b", branch]);
  await execFileP("git", ["-C", upstreamPath, "commit", "--allow-empty", "-m", "skill commit"]);
}

describe("autoRegisterSkill", () => {
  it("skips non-skills repos", async () => {
    const { taskId } = await seedRepoAndTask("example");
    const skillRunner = mock<SkillRunner>();

    const result = await autoRegisterSkill(
      {
        runInTx: tx,
        store,
        agentStore,
        secretsStore: fakeSecretsStore(validIdentity),
        skillRunner,
        publisher: mock<EventPublisher>(),
        postRejection: vi.fn<PostRejection>(),
        skillsRepoPath: bareRepoPath,
      },
      { taskId },
    );

    expect(result).toEqual({ kind: "skipped", reason: "not_skills_repo" });
    expect(skillRunner.register).not.toHaveBeenCalled();
  });

  it("skips when task row is missing", async () => {
    const skillRunner = mock<SkillRunner>();
    const result = await autoRegisterSkill(
      {
        runInTx: tx,
        store,
        agentStore,
        secretsStore: fakeSecretsStore(validIdentity),
        skillRunner,
        publisher: mock<EventPublisher>(),
        postRejection: vi.fn<PostRejection>(),
        skillsRepoPath: bareRepoPath,
      },
      { taskId: "01900000-0000-7000-8000-000000000000" },
    );
    expect(result).toEqual({ kind: "skipped", reason: "task_not_found" });
    expect(skillRunner.register).not.toHaveBeenCalled();
  });

  it("skips when github identity is missing", async () => {
    const { taskId } = await seedRepoAndTask(SKILLS_CODING_REPO_NAME);
    const skillRunner = mock<SkillRunner>();
    const result = await autoRegisterSkill(
      {
        runInTx: tx,
        store,
        agentStore,
        secretsStore: fakeSecretsStore(undefined),
        skillRunner,
        publisher: mock<EventPublisher>(),
        postRejection: vi.fn<PostRejection>(),
        skillsRepoPath: bareRepoPath,
      },
      { taskId },
    );
    expect(result).toEqual({ kind: "skipped", reason: "identity_unavailable" });
    expect(skillRunner.register).not.toHaveBeenCalled();
  });

  it("skips a skill draft's task, which the draft registers", async () => {
    const { taskId } = await seedRepoAndTask(SKILLS_CODING_REPO_NAME, { draftId: "draft-1" });
    const skillRunner = mock<SkillRunner>();

    const result = await autoRegisterSkill(
      {
        runInTx: tx,
        store,
        agentStore,
        secretsStore: fakeSecretsStore(validIdentity),
        skillRunner,
        publisher: mock<EventPublisher>(),
        postRejection: vi.fn<PostRejection>(),
        skillsRepoPath: bareRepoPath,
      },
      { taskId },
    );

    expect(result).toEqual({ kind: "skipped", reason: "draft_task" });
    expect(skillRunner.register).not.toHaveBeenCalled();
  });

  it("skips when worktree_assignment is null", async () => {
    const { taskId } = await seedRepoAndTask(SKILLS_CODING_REPO_NAME, {
      withWorktreeAssignment: false,
    });
    const skillRunner = mock<SkillRunner>();
    const result = await autoRegisterSkill(
      {
        runInTx: tx,
        store,
        agentStore,
        secretsStore: fakeSecretsStore(validIdentity),
        skillRunner,
        publisher: mock<EventPublisher>(),
        postRejection: vi.fn<PostRejection>(),
        skillsRepoPath: bareRepoPath,
      },
      { taskId },
    );
    expect(result).toEqual({ kind: "skipped", reason: "task_never_started" });
    expect(skillRunner.register).not.toHaveBeenCalled();
  });

  it("fetches the PR branch and calls runner.register for the skills repo", async () => {
    const { taskId, branch } = await seedRepoAndTask(SKILLS_CODING_REPO_NAME);
    await pushBranchToUpstream(branch);

    // `riskTier` on RegisterResult is auto-derived from declared effects,
    // distinct from the manifest's `tier` (wasm | container).
    const registerResult = liveRegisterResult({ name: "btc-spot" });
    const skillRunner = mock<SkillRunner>();
    skillRunner.register.mockResolvedValue(registerResult);
    const publisher = mock<EventPublisher>();

    const result = await autoRegisterSkill(
      {
        runInTx: tx,
        store,
        agentStore,
        secretsStore: fakeSecretsStore(validIdentity),
        skillRunner,
        publisher,
        postRejection: vi.fn<PostRejection>(),
        skillsRepoPath: bareRepoPath,
      },
      { taskId },
    );

    // Ids and the status: the result is the workflow's, in history.
    expect(result).toEqual({
      kind: "registered",
      status: "live",
      skillId: registerResult.skillId,
      deployId: registerResult.deployId,
    });
    // No conversation on the task: the owner is the origin.
    expect(skillRunner.register).toHaveBeenCalledWith({
      branch,
      origin: { kind: "owner" },
      signal: expect.any(AbortSignal),
    });
    // Nowhere to post the outcome.
    expect(publisher.send).not.toHaveBeenCalled();

    const { stdout } = await execFileP("git", [
      "-C",
      bareRepoPath,
      "rev-parse",
      `refs/heads/${branch}`,
    ]);
    expect(stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  it("registers with the task conversation's user and profile as the origin", async () => {
    const origin = await tx(async (trx) => {
      const user = await agentStore.createUser(trx);
      const profile = await agentStore
        .createProfile(trx, {
          userId: user.id,
          name: "work",
          basePrompt: "",
          model: "m",
          toolSet: [],
        })
        .then(expectOk);
      const conversation = await agentStore.createConversation(trx, {
        userId: user.id,
        profileId: profile.id,
        isPrivate: true,
      });
      return { userId: user.id, profileId: profile.id, conversationId: conversation.id };
    });
    const { taskId, branch } = await seedRepoAndTask(SKILLS_CODING_REPO_NAME, {
      conversationId: origin.conversationId,
    });
    await pushBranchToUpstream(branch);
    const skillRunner = mock<SkillRunner>();
    skillRunner.register.mockResolvedValue(liveRegisterResult({ name: "btc-spot" }));
    const publisher = mock<EventPublisher>();

    await autoRegisterSkill(
      {
        runInTx: tx,
        store,
        agentStore,
        secretsStore: fakeSecretsStore(validIdentity),
        skillRunner,
        publisher,
        postRejection: vi.fn<PostRejection>(),
        skillsRepoPath: bareRepoPath,
      },
      { taskId },
    );

    expect(skillRunner.register).toHaveBeenCalledWith({
      branch,
      origin: { kind: "conversation", userId: origin.userId, profileId: origin.profileId },
      signal: expect.any(AbortSignal),
    });
    // The outcome is posted where the skill was asked for.
    expect(publisher.send).toHaveBeenCalledTimes(1);
    expect(publisher.send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "skills/deploy/outcome",
        id: `skill-deploy-outcome-${FIXTURE_DEPLOY_ID}`,
        data: { conversationId: origin.conversationId, deployId: FIXTURE_DEPLOY_ID },
      }),
    );
  });

  describe("a rejected register", () => {
    const ERROR = "schema: PLANTED-ERROR";

    /** A task on a conversation, or none, whose register rejects `PLANTED-NAME`. */
    async function rejected(conversation: "seeded" | "none", postRejection: PostRejection) {
      const conversationId = conversation === "seeded" ? await seedConversation() : undefined;
      const { taskId, branch } = await seedRepoAndTask(SKILLS_CODING_REPO_NAME, {
        ...(conversationId !== undefined && { conversationId }),
      });
      await pushBranchToUpstream(branch);
      const skillRunner = mock<SkillRunner>();
      skillRunner.register.mockResolvedValue({
        name: "PLANTED-NAME",
        riskTier: "notify",
        status: "rejected",
        gitSha: "abc1234",
        errors: [ERROR],
      });
      const publisher = mock<EventPublisher>();
      const run = () =>
        autoRegisterSkill(
          {
            runInTx: tx,
            store,
            agentStore,
            secretsStore: fakeSecretsStore(validIdentity),
            skillRunner,
            publisher,
            postRejection,
            skillsRepoPath: bareRepoPath,
          },
          { taskId },
        );
      return { run, taskId, conversationId, skillRunner, publisher };
    }

    const REJECTED = { kind: "registered", status: "rejected", skillId: null, deployId: null };

    it("is posted with its errors, and neither emitted nor returned", async () => {
      const postRejection = vi.fn<PostRejection>();
      const { run, taskId, conversationId, publisher } = await rejected("seeded", postRejection);

      expect(await run()).toEqual(REJECTED);

      expect(publisher.send).not.toHaveBeenCalled();
      expect(postRejection.mock.calls).toEqual([
        [
          {
            conversationId,
            taskId,
            skillName: "PLANTED-NAME",
            gitSha: "abc1234",
            errors: [ERROR],
          },
        ],
      ]);
    });

    it("is posted nowhere for a task with no conversation", async () => {
      const postRejection = vi.fn<PostRejection>();
      const { run } = await rejected("none", postRejection);

      expect(await run()).toEqual(REJECTED);
      expect(postRejection).not.toHaveBeenCalled();
    });

    it("stands when its post throws, logged by the error's class and the task", async () => {
      const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      const { run, taskId, skillRunner } = await rejected("seeded", async () => {
        throw new TypeError(`cannot send ${ERROR}`);
      });

      try {
        expect(await run()).toEqual(REJECTED);
        expect(skillRunner.register).toHaveBeenCalledTimes(1);
        expect(error.mock.calls).toEqual([
          [
            { taskId, err: expect.objectContaining({ name: "TypeError" }) },
            "auto-register: rejection not posted",
          ],
        ]);
        expect(JSON.stringify(error.mock.calls)).not.toContain("PLANTED");
      } finally {
        error.mockRestore();
      }
    });

    it("stands when its post hangs, a minute later", async () => {
      const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      const posting = Promise.withResolvers<void>();
      const { run, taskId } = await rejected("seeded", () => {
        // From here on, so git and the database run in real time.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        posting.resolve();
        return new Promise(() => {});
      });

      try {
        const result = run();
        let settled = false;
        void result.finally(() => {
          settled = true;
        });
        await posting.promise;
        await vi.advanceTimersByTimeAsync(59_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await result).toEqual(REJECTED);
        expect(error).toHaveBeenCalledWith(
          { taskId, timeoutMs: 60_000 },
          "auto-register: rejection still being posted; not awaited",
        );
      } finally {
        vi.useRealTimers();
        error.mockRestore();
      }
    });
  });

  it("throws rather than deploy as the owner when the task's conversation doesn't resolve", async () => {
    const conversationId = await seedConversation();
    const { taskId, branch } = await seedRepoAndTask(SKILLS_CODING_REPO_NAME, { conversationId });
    await pushBranchToUpstream(branch);
    const skillRunner = mock<SkillRunner>();

    await expect(
      autoRegisterSkill(
        {
          runInTx: tx,
          store,
          agentStore: { getConversation: vi.fn().mockResolvedValue(undefined) },
          secretsStore: fakeSecretsStore(validIdentity),
          skillRunner,
          publisher: mock<EventPublisher>(),
          postRejection: vi.fn<PostRejection>(),
          skillsRepoPath: bareRepoPath,
        },
        { taskId },
      ),
    ).rejects.toThrow(`conversation ${conversationId} not found`);
    expect(skillRunner.register).not.toHaveBeenCalled();
  });

  it.each(["main", "draft/019e0df3-be2c-78b2-a392-c19ef36d1ff4"])(
    "skips %s, a branch outside cogmo/, before it fetches",
    async (branch) => {
      const { taskId } = await seedRepoAndTask(SKILLS_CODING_REPO_NAME);
      // Names a user's task never gets: `main` would clobber the bare repo's,
      // and a draft's stays off whatever source its row reads.
      await writeAsPlanRun(tx, store, taskId, {
        worktreeAssignment: {
          type: "host-path",
          branch,
          worktreePath: `/worktrees/skills/${taskId}`,
        },
      });
      const skillRunner = mock<SkillRunner>();
      const result = await autoRegisterSkill(
        {
          runInTx: tx,
          store,
          agentStore,
          secretsStore: fakeSecretsStore(validIdentity),
          skillRunner,
          publisher: mock<EventPublisher>(),
          postRejection: vi.fn<PostRejection>(),
          skillsRepoPath: bareRepoPath,
        },
        { taskId },
      );
      expect(result).toEqual({ kind: "skipped", reason: "unsafe_branch" });
      expect(skillRunner.register).not.toHaveBeenCalled();
    },
  );

  it("runs register under a 300 s deadline", async () => {
    const { taskId, branch } = await seedRepoAndTask(SKILLS_CODING_REPO_NAME);
    await pushBranchToUpstream(branch);
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const skillRunner = mock<SkillRunner>();
    skillRunner.register.mockResolvedValue(liveRegisterResult({ name: "btc-spot" }));

    try {
      await autoRegisterSkill(
        {
          runInTx: tx,
          store,
          agentStore,
          secretsStore: fakeSecretsStore(validIdentity),
          skillRunner,
          publisher: mock<EventPublisher>(),
          postRejection: vi.fn<PostRejection>(),
          skillsRepoPath: bareRepoPath,
        },
        { taskId },
      );

      expect(timeout).toHaveBeenCalledWith(300_000);
      expect(skillRunner.register).toHaveBeenCalledWith({
        branch,
        origin: { kind: "owner" },
        signal: deadline.signal,
      });
    } finally {
      timeout.mockRestore();
    }
  });
});
