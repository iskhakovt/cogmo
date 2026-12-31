import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../../db/index.js";
import { findPgErrorByCode } from "../../../db/pg-errors.js";
import { DrizzleSandboxStore } from "../../../sandbox/store/index.js";
import type { ContainerLabels, ResourceLimits } from "../../../sandbox/types.js";
import { expectDefined, expectOk } from "../../../test/assertions.js";
import {
  FAILED_SUITE_FINDINGS,
  PARKED_PR_METADATA,
  PASSED_PRESUBMIT_VERDICT,
  PLAN_RUN,
  parkCodingTaskAt,
  REFUSED_PRESUBMIT_VERDICT,
  writeAsPlanRun,
} from "../../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../../test/pglite.js";
import { insertSandboxInstance } from "../../../test/sandbox-instance.js";
import { DrizzleAgentStore } from "../../store/index.js";
import { PRESUBMIT_FIX_PASSES, type PresubmitVerdict } from "../types.js";
import { type CodingBackend, type CodingTaskStatus, DrizzleCodingStore } from "./index.js";
import { codingTasks } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleCodingStore;
let sandboxStore: DrizzleSandboxStore;
let agentStore: DrizzleAgentStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleCodingStore();
  sandboxStore = new DrizzleSandboxStore();
  agentStore = new DrizzleAgentStore();
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const RESOURCE_LIMITS: ResourceLimits = {
  cpus: 2,
  memory_bytes: 2 * 1024 * 1024 * 1024,
  pids: 256,
};

const REPO_DEFAULTS = {
  defaultBranch: "main",
  remoteUrl: "git@github.com:user/cogmo.git",
  devcontainer: null,
  allowedBackends: ["claude"] as ReadonlyArray<CodingBackend>,
  verifyCommand: "pnpm typecheck && pnpm lint && pnpm test",
  authorRunsCode: true,
  verifyInstallCommand: null,
  taskTokenBudget: 200_000,
  taskWallTimeSeconds: 1800,
  maxConcurrentTasks: 1,
};

async function seedRepo(name = "cogmo"): Promise<string> {
  const row = await tx((trx) =>
    store
      .insertRepo(trx, {
        name,
        localPath: `/var/lib/cogmo/repos/${name}`,
        ...REPO_DEFAULTS,
      })
      .then(expectOk),
  );
  return row.id;
}

/** The token the usage tests' run claims its task under. */
const USAGE_TOKEN = "coding-task-execute:plan-approved-t@run-1";

/** Claims a queued task at `planning` under {@link USAGE_TOKEN}, for the owned usage writes. */
async function claimForUsage(taskId: string): Promise<void> {
  const claim = await tx((trx) =>
    store.transitionTaskStatus(trx, taskId, "queued", "planning", { claim: USAGE_TOKEN }),
  );
  expect(claim).toEqual({ kind: "transitioned" });
}

/** Create a real conversation (user → profile → conversation) for the FK. */
async function seedConversation(): Promise<string> {
  const user = await tx((trx) => agentStore.createUser(trx));
  const profile = await tx((trx) =>
    agentStore
      .createProfile(trx, {
        userId: user.id,
        name: "default",
        basePrompt: "p",
        model: "test-model",
        toolSet: [],
      })
      .then(expectOk),
  );
  const conv = await tx((trx) =>
    agentStore.createConversation(trx, {
      userId: user.id,
      profileId: profile.id,
      isPrivate: true,
    }),
  );
  return conv.id;
}

function labels(extra: Partial<ContainerLabels> = {}): ContainerLabels {
  return {
    "cogmo.managed": "true",
    "cogmo.instance": "i",
    "cogmo.root_task": "t",
    "cogmo.parent": "",
    "cogmo.depth": "0",
    ...extra,
  };
}

/** Stamps `runId` as the task's claimant, as a run's claim does. */
async function claimAs(id: string, runId: string): Promise<void> {
  await db.execute(sql`UPDATE coding_tasks SET claimed_by_run_id = ${runId} WHERE id = ${id}`);
}

async function seedContainer(): Promise<string> {
  const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
  const c = await tx((trx) =>
    sandboxStore.insertContainer(trx, {
      dockerId: `d-${Math.random().toString(36).slice(2)}`,
      parentId: null,
      rootTaskId: "019d0000-0000-7000-8000-00000000abcd",
      depth: 0,
      image: "cogmo/devbase:test",
      runtime: "sysbox-runc",
      labels: labels(),
      resourceLimits: RESOURCE_LIMITS,
      ttlExpiresAt: new Date(Date.now() + 60_000),
      instanceId: inst.id,
    }),
  );
  return c.id;
}

describe("DrizzleCodingStore", () => {
  describe("idempotent submission", () => {
    it("recovers the original row for a repeated key, and keeps unkeyed inserts distinct", async () => {
      const repoId = await seedRepo();
      const params = {
        repoId,
        goal: "g",
        triggerSource: "user" as const,
        backend: "claude" as const,
      };

      const first = await tx((trx) =>
        store.insertOrRecoverTask(trx, { ...params, idempotencyKey: "k1" }),
      );
      const second = await tx((trx) =>
        store.insertOrRecoverTask(trx, { ...params, idempotencyKey: "k1" }),
      );
      expect(first.kind).toBe("new");
      expect(second.kind).toBe("recovered");
      expect(second.row.id).toBe(first.row.id);

      const other = await tx((trx) =>
        store.insertOrRecoverTask(trx, { ...params, idempotencyKey: "k2" }),
      );
      expect(other.kind).toBe("new");
      expect(other.row.id).not.toBe(first.row.id);

      // Postgres treats nulls as not-equal under a plain UNIQUE, so
      // unkeyed callers (CLI, evolution triggers) never collide.
      const a = await tx((trx) => store.insertTask(trx, params));
      const b = await tx((trx) => store.insertTask(trx, params));
      expect(a.id).not.toBe(b.id);
      expect(a.idempotencyKey).toBeNull();
    });

    it("looks a submission up by key", async () => {
      const repoId = await seedRepo();
      const inserted = await tx((trx) =>
        store.insertOrRecoverTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
          idempotencyKey: "k3",
        }),
      );
      expect(await tx((trx) => store.getTaskByIdempotencyKey(trx, "k3"))).toMatchObject({
        id: inserted.row.id,
      });
      expect(await tx((trx) => store.getTaskByIdempotencyKey(trx, "nope"))).toBeUndefined();
    });
  });

  describe("repos", () => {
    it("inserts and retrieves a repo with parsed JSONB defaults", async () => {
      const row = await tx((trx) =>
        store
          .insertRepo(trx, {
            name: "cogmo",
            localPath: "/var/lib/cogmo/repos/cogmo",
            ...REPO_DEFAULTS,
          })
          .then(expectOk),
      );
      expect(row.name).toBe("cogmo");
      expect(row.allowedBackends).toEqual(["claude"]);
      expect(row.devcontainer).toBeNull();
      expect(row.maxConcurrentTasks).toBe(1);
      expect(row.identityName).toBe("default");

      const byName = await tx((trx) => store.getRepoByName(trx, "cogmo"));
      expect(byName?.id).toBe(row.id);
      const byId = await tx((trx) => store.getRepoById(trx, row.id));
      expect(byId?.name).toBe("cogmo");
    });

    it("identityName overrides the default when provided", async () => {
      const row = await tx((trx) =>
        store
          .insertRepo(trx, {
            name: "acme",
            localPath: "/repos/acme",
            ...REPO_DEFAULTS,
            identityName: "acme-bot",
          })
          .then(expectOk),
      );
      expect(row.identityName).toBe("acme-bot");
      const reloaded = await tx((trx) => store.getRepoById(trx, row.id));
      expect(reloaded?.identityName).toBe("acme-bot");
    });

    it("returns repo_name_taken for a duplicate name and leaves the transaction usable", async () => {
      await seedRepo();
      const { duplicate, other } = await tx(async (trx) => {
        const duplicate = await store.insertRepo(trx, {
          name: "cogmo",
          localPath: "/elsewhere/cogmo",
          ...REPO_DEFAULTS,
        });
        const other = await store
          .insertRepo(trx, { name: "other", localPath: "/repos/other", ...REPO_DEFAULTS })
          .then(expectOk);
        return { duplicate, other };
      });

      expect(duplicate._unsafeUnwrapErr()).toEqual({ kind: "repo_name_taken", name: "cogmo" });
      expect((await tx((trx) => store.listRepos(trx))).map((r) => r.name)).toEqual([
        "cogmo",
        other.name,
      ]);
    });

    it("insertOrRecoverRepo recovers the stored row for a repeated name without overwriting it", async () => {
      const first = await tx((trx) =>
        store.insertOrRecoverRepo(trx, {
          name: "skills",
          localPath: "/var/lib/cogmo/skills",
          ...REPO_DEFAULTS,
        }),
      );
      const second = await tx((trx) =>
        store.insertOrRecoverRepo(trx, {
          name: "skills",
          localPath: "/elsewhere/skills",
          ...REPO_DEFAULTS,
          remoteUrl: "git@github.com:user/other.git",
          maxConcurrentTasks: 4,
        }),
      );

      expect(first.kind).toBe("new");
      expect(second.kind).toBe("recovered");
      expect(second.row).toEqual(first.row);
      expect(await tx((trx) => store.listRepos(trx))).toHaveLength(1);
    });

    it("stores and round-trips devcontainer JSONB", async () => {
      const row = await tx((trx) =>
        store
          .insertRepo(trx, {
            name: "with-dev",
            localPath: "/repos/with-dev",
            ...REPO_DEFAULTS,
            devcontainer: {
              image: "ghcr.io/example/devcontainer:1",
              features: { "ghcr.io/devcontainers/features/node:1": { version: "24" } },
              postCreateCommand: ["pnpm", "install"],
              forwardPorts: [3000, "5432:5432"],
            },
          })
          .then(expectOk),
      );
      expect(row.devcontainer?.image).toBe("ghcr.io/example/devcontainer:1");
      const reloaded = await tx((trx) => store.getRepoById(trx, row.id));
      expect(reloaded?.devcontainer?.forwardPorts).toEqual([3000, "5432:5432"]);
    });

    it("rejects malformed devcontainer via raw SQL on read", async () => {
      // DevcontainerSpecSchema is `.passthrough()`, so unknown keys are
      // accepted (forward compat); typed fields still validate. Corrupt
      // `image` with a non-string value to trigger Zod rejection on read.
      const id = await seedRepo();
      await db.execute(
        sql`UPDATE coding_repos SET devcontainer = '{"image":123}'::jsonb WHERE id = ${id}`,
      );
      await expect(tx((trx) => store.getRepoById(trx, id))).rejects.toThrow();
    });

    it("supports both backends in allowedBackends", async () => {
      const row = await tx((trx) =>
        store
          .insertRepo(trx, {
            name: "multi",
            localPath: "/repos/multi",
            ...REPO_DEFAULTS,
            allowedBackends: ["claude", "codex"],
          })
          .then(expectOk),
      );
      expect(row.allowedBackends).toEqual(["claude", "codex"]);
    });

    it("listRepos returns rows in name order", async () => {
      await seedRepo("zebra");
      await seedRepo("alpha");
      await seedRepo("mid");
      const rows = await tx((trx) => store.listRepos(trx));
      expect(rows.map((r) => r.name)).toEqual(["alpha", "mid", "zebra"]);
    });

    it("removeRepo deletes the row", async () => {
      const id = await seedRepo();
      await tx((trx) => store.removeRepo(trx, id));
      expect(await tx((trx) => store.getRepoById(trx, id))).toBeUndefined();
    });

    it("getRepoByName returns null for unknown name", async () => {
      expect(await tx((trx) => store.getRepoByName(trx, "nope"))).toBeUndefined();
    });

    it("updateRepoRemoteUrl updates only `remote_url`, leaves other columns alone", async () => {
      // Seed with a known remote, then swap it. Reload the full row to make
      // sure no other column drifted — `updateRepoRemoteUrl` is the only
      // mutation we accept on the otherwise insert-once `coding_repos`
      // table, so a future regression that widens the UPDATE would silently
      // overwrite columns the operator didn't intend to touch.
      const inserted = await tx((trx) =>
        store
          .insertRepo(trx, {
            name: "skills",
            localPath: "/var/lib/cogmo/skills",
            ...REPO_DEFAULTS,
            remoteUrl: "git@github.com:user/old-skills.git",
          })
          .then(expectOk),
      );

      await tx((trx) =>
        store.updateRepoRemoteUrl(trx, inserted.id, "git@github.com:user/new-skills.git"),
      );

      const reloaded = await tx((trx) => store.getRepoById(trx, inserted.id));
      expect(reloaded?.remoteUrl).toBe("git@github.com:user/new-skills.git");
      // Every other column unchanged.
      expect(reloaded?.name).toBe(inserted.name);
      expect(reloaded?.localPath).toBe(inserted.localPath);
      expect(reloaded?.defaultBranch).toBe(inserted.defaultBranch);
      expect(reloaded?.allowedBackends).toEqual(inserted.allowedBackends);
      expect(reloaded?.verifyCommand).toBe(inserted.verifyCommand);
      expect(reloaded?.taskTokenBudget).toBe(inserted.taskTokenBudget);
      expect(reloaded?.taskWallTimeSeconds).toBe(inserted.taskWallTimeSeconds);
      expect(reloaded?.maxConcurrentTasks).toBe(inserted.maxConcurrentTasks);
      expect(reloaded?.identityName).toBe(inserted.identityName);
      expect(reloaded?.verifyTimeoutSeconds).toBe(inserted.verifyTimeoutSeconds);
      expect(reloaded?.createdAt.getTime()).toBe(inserted.createdAt.getTime());
    });

    it("updateRepoVerifySettings updates the verify settings, leaves other columns alone", async () => {
      const SETTINGS = {
        verifyCommand: ".cogmo/verify",
        verifyInstallCommand: ".cogmo/prepare",
        authorRunsCode: false,
      };
      const inserted = await tx((trx) =>
        store
          .insertRepo(trx, {
            name: "skills",
            localPath: "/var/lib/cogmo/skills",
            ...REPO_DEFAULTS,
            verifyCommand: "true",
            authorRunsCode: true,
            verifyInstallCommand: null,
          })
          .then(expectOk),
      );

      await tx((trx) => store.updateRepoVerifySettings(trx, inserted.id, SETTINGS));

      const reloaded = await tx((trx) => store.getRepoById(trx, inserted.id));
      expect(reloaded).toEqual({
        ...inserted,
        ...SETTINGS,
      });
    });

    it("updateRepoRemoteUrl on an unknown id is a silent no-op", async () => {
      // UPDATE … WHERE id = <nonexistent> affects zero rows; not an error.
      // Caller responsibility to verify the row exists before calling — we
      // don't pretend to enforce it here.
      await expect(
        tx((trx) => store.updateRepoRemoteUrl(trx, "00000000-0000-0000-0000-000000000000", "x")),
      ).resolves.toBeUndefined();
    });
  });

  describe("tasks", () => {
    it("inserts a task in queued status with nullable fields null", async () => {
      const repoId = await seedRepo();
      const row = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "refactor steering rules",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      expect(row.status).toBe("queued");
      expect(row.goal).toBe("refactor steering rules");
      expect(row.triggerSource).toBe("user");
      expect(row.triggerRef).toBeNull();
      expect(row.sessionId).toBeNull();
      expect(row.containerId).toBeNull();
      expect(row.worktreeAssignment).toBeNull();
      expect(row.plan).toBeNull();
      expect(row.planApprovedAt).toBeNull();
      expect(row.prMetadata).toBeNull();
      expect(row.failureReason).toBeNull();
      expect(row.resourceUsage).toBeNull();
      expect(row.prMetadata).toBeNull();
    });

    it("getTaskStatuses reports each known task's status, a row with unparseable JSONB included", async () => {
      const repoId = await seedRepo();
      const insert = () =>
        tx((trx) =>
          store.insertTask(trx, {
            repoId,
            goal: "g",
            triggerSource: "user",
            backend: "claude",
          }),
        );
      const queued = await insert();
      const corrupt = await insert();
      await tx((trx) => store.cancelTaskIfActive(trx, corrupt.id, "user_cancelled"));
      // Bypass the store: a JSONB value its schema rejects on read.
      await db.execute(
        sql`UPDATE coding_tasks SET worktree_assignment = '{"type":"bogus"}'::jsonb WHERE id = ${corrupt.id}`,
      );

      const rows = await tx((trx) =>
        store.getTaskStatuses(trx, [queued.id, corrupt.id, "019d0000-0000-7000-8000-000000000abc"]),
      );

      expect([...rows].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        [
          { id: queued.id, status: "queued" },
          { id: corrupt.id, status: "cancelled" },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      );
    });

    it("getTaskStatuses with empty input returns empty array", async () => {
      expect(await tx((trx) => store.getTaskStatuses(trx, []))).toEqual([]);
    });

    it("setOwnedTaskFields persists branch + worktreePath atomically as JSONB", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, t.id, "planning");
      await writeAsPlanRun(tx, store, t.id, {
        worktreeAssignment: {
          type: "host-path",
          branch: "cogmo/abc12345",
          worktreePath: "/var/lib/cogmo/worktrees/cogmo/abc12345",
        },
      });
      const reloaded = await tx((trx) => store.getTask(trx, t.id));
      expect(reloaded?.worktreeAssignment).toEqual({
        type: "host-path",
        branch: "cogmo/abc12345",
        worktreePath: "/var/lib/cogmo/worktrees/cogmo/abc12345",
      });
    });

    it("a repeated worktree assignment is idempotent — second call replaces with the second value", async () => {
      // Models the orchestrator-retry path: if `allocateTaskWorktree` runs
      // twice (first attempt persisted assignment then crashed before
      // returning), the second run derives the same branch/path from the
      // same task id and writes again. Last write wins; the task ends up
      // in the right state either way.
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, t.id, "planning");
      await writeAsPlanRun(tx, store, t.id, {
        worktreeAssignment: {
          type: "host-path",
          branch: "cogmo/aaaa",
          worktreePath: "/p1",
        },
      });
      await writeAsPlanRun(tx, store, t.id, {
        worktreeAssignment: {
          type: "host-path",
          branch: "cogmo/aaaa",
          worktreePath: "/p1",
        },
      });
      const reloaded = await tx((trx) => store.getTask(trx, t.id));
      expect(reloaded?.worktreeAssignment).toEqual({
        type: "host-path",
        branch: "cogmo/aaaa",
        worktreePath: "/p1",
      });
    });

    it("setOwnedTaskFields rejects an assignment with an empty branch (Zod schema)", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await expect(
        writeAsPlanRun(tx, store, t.id, {
          worktreeAssignment: {
            type: "host-path",
            branch: "",
            worktreePath: "/p",
          },
        }),
      ).rejects.toThrow();
    });

    it("rejects task with non-existent repo (FK)", async () => {
      await expect(
        tx((trx) =>
          store.insertTask(trx, {
            repoId: "019d0000-0000-7000-8000-0000000000ff",
            goal: "x",
            triggerSource: "user",
            backend: "claude",
          }),
        ),
      ).rejects.toThrow();
    });

    it("failTaskIfNonTerminal writes the reason and detail, and an empty detail as null", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );

      await tx((trx) =>
        store.failTaskIfNonTerminal(trx, t.id, {
          reason: "verify_failed",
          detail: "exit 1\n\n3 tests failed",
        }),
      );
      const failed = await tx((trx) => store.getTask(trx, t.id));
      expect(failed?.status).toBe("failed");
      expect(failed?.failureReason).toBe("verify_failed");
      expect(failed?.failureDetail).toBe("exit 1\n\n3 tests failed");

      const other = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await tx((trx) =>
        store.failTaskIfNonTerminal(trx, other.id, { reason: "run_terminated", detail: "" }),
      );
      const blank = await tx((trx) => store.getTask(trx, other.id));
      expect(blank?.failureReason).toBe("run_terminated");
      expect(blank?.failureDetail).toBeNull();
    });

    it("the owning run's session, container and plan, and attachTaskPr, persist", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      const containerId = await seedContainer();

      await writeAsPlanRun(tx, store, t.id, { sessionId: "sess-uuid-1" });
      await writeAsPlanRun(tx, store, t.id, { containerId });
      await writeAsPlanRun(tx, store, t.id, { plan: "## Plan\n1. ..." });
      await parkCodingTaskAt(tx, store, t.id, "pushed");
      await tx((trx) =>
        store.attachTaskPr(trx, t.id, {
          url: "https://github.com/user/repo/pull/42",
          number: 42,
          branchSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
          openedAt: "2026-04-28T12:00:00.000Z",
        }),
      );

      const row = await tx((trx) => store.getTask(trx, t.id));
      expect(row?.sessionId).toBe("sess-uuid-1");
      expect(row?.containerId).toBe(containerId);
      expect(row?.plan).toBe("## Plan\n1. ...");
      expect(row?.prMetadata).toEqual({
        url: "https://github.com/user/repo/pull/42",
        number: 42,
        branchSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        openedAt: "2026-04-28T12:00:00.000Z",
      });
    });

    it("attachTaskPr rejects malformed input via Zod", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await expect(
        tx((trx) =>
          store.attachTaskPr(trx, t.id, {
            url: "not-a-url",
            number: 1,
            branchSha: "tooshort",
            openedAt: "not-a-date",
          }),
        ),
      ).rejects.toThrow();
    });

    it("setTaskResourceUsage validates and persists JSONB", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await claimForUsage(t.id);
      await tx((trx) =>
        store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, {
          memory_bytes: { managed: 1024, user: 2048, project: 512 },
          tokens_input: 5000,
          tokens_output: 1200,
        }),
      );
      const row = await tx((trx) => store.getTask(trx, t.id));
      expect(row?.resourceUsage?.memory_bytes?.managed).toBe(1024);
      expect(row?.resourceUsage?.tokens_output).toBe(1200);
    });

    it("setTaskResourceUsage rejects unknown fields (strict schema)", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await expect(
        // @ts-expect-error: intentionally invalid input — verifies runtime Zod rejection
        tx((trx) => store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, { unknown_field: 1 })),
      ).rejects.toThrow();
    });

    it("setTaskResourceUsage refuses a token that does not own the task", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, { repoId, goal: "g", triggerSource: "user", backend: "claude" }),
      );
      await claimForUsage(t.id);

      expect(
        await tx((trx) =>
          store.setTaskResourceUsage(trx, t.id, "another@run", { tokens_input: 1 }),
        ),
      ).toEqual({ kind: "left", via: "moved", status: "planning" });
      await tx((trx) => store.cancelTaskIfActive(trx, t.id, "user_cancelled"));
      expect(
        await tx((trx) => store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, { tokens_input: 1 })),
      ).toEqual({ kind: "left", via: "ended", status: "cancelled" });
      expect((await tx((trx) => store.getTask(trx, t.id)))?.resourceUsage).toBeNull();
    });

    it("setTaskResourceUsage shallow-merges across calls (prior fields preserved)", async () => {
      // Phase 3c.5 changed the contract from replace to merge so the
      // execute orchestrator can write `sandbox` lifecycle at create
      // time + extend with `deleted_at` at teardown without clobbering
      // the CLI-reported `tokens_*`/`cost_usd`.
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await claimForUsage(t.id);
      // First write: sandbox lifecycle when the container is created.
      await tx((trx) =>
        store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, {
          sandbox: {
            backend: "daytona",
            created_at: "2026-05-11T10:00:00.000Z",
            provisioned: { cpu: 2, memory_bytes: 2_147_483_648 },
          },
        }),
      );
      // Second write: CLI usage from result events. Must not clobber sandbox.
      await tx((trx) =>
        store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, {
          tokens_input: 5000,
          tokens_output: 1200,
          cost_usd: 0.42,
        }),
      );
      // Third write: deleted_at appended. Caller is expected to pass
      // the full nested object (top-level merge replaces `sandbox`).
      await tx((trx) =>
        store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, {
          sandbox: {
            backend: "daytona",
            created_at: "2026-05-11T10:00:00.000Z",
            deleted_at: "2026-05-11T10:05:30.000Z",
            provisioned: { cpu: 2, memory_bytes: 2_147_483_648 },
          },
        }),
      );

      const row = await tx((trx) => store.getTask(trx, t.id));
      expect(row?.resourceUsage).toMatchObject({
        sandbox: {
          backend: "daytona",
          created_at: "2026-05-11T10:00:00.000Z",
          deleted_at: "2026-05-11T10:05:30.000Z",
          provisioned: { cpu: 2, memory_bytes: 2_147_483_648 },
        },
        tokens_input: 5000,
        tokens_output: 1200,
        cost_usd: 0.42,
      });
    });

    it("setTaskSandboxDeletedAt stamps the nested path atomically", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await claimForUsage(t.id);
      await tx((trx) =>
        store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, {
          sandbox: {
            backend: "daytona",
            created_at: "2026-05-11T12:00:00.000Z",
            provisioned: { cpu: 2, memory_bytes: 2_147_483_648 },
          },
          tokens_input: 1000,
        }),
      );
      await tx((trx) =>
        store.setTaskSandboxDeletedAt(trx, t.id, USAGE_TOKEN, "2026-05-11T12:03:14.000Z"),
      );

      const row = await tx((trx) => store.getTask(trx, t.id));
      expect(row?.resourceUsage?.sandbox?.deleted_at).toBe("2026-05-11T12:03:14.000Z");
      // Sibling fields on the sandbox block and other top-level fields
      // are preserved — jsonb_set targets only the nested path.
      expect(row?.resourceUsage?.sandbox?.backend).toBe("daytona");
      expect(row?.resourceUsage?.sandbox?.created_at).toBe("2026-05-11T12:00:00.000Z");
      expect(row?.resourceUsage?.tokens_input).toBe(1000);
    });

    it("setTaskSandboxDeletedAt stamps nothing for a run that is not the claimant", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, { repoId, goal: "g", triggerSource: "user", backend: "claude" }),
      );
      await claimForUsage(t.id);
      await tx((trx) =>
        store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, {
          sandbox: {
            backend: "fake",
            created_at: "2026-05-11T12:00:00.000Z",
            provisioned: { cpu: 1, memory_bytes: 1 },
          },
        }),
      );

      await tx((trx) =>
        store.setTaskSandboxDeletedAt(trx, t.id, "another-run", "2026-05-11T12:03:14.000Z"),
      );

      const row = await tx((trx) => store.getTask(trx, t.id));
      expect(row?.resourceUsage?.sandbox?.deleted_at).toBeUndefined();
    });

    it("setTaskSandboxDeletedAt is a no-op when sandbox block is absent", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await claimForUsage(t.id);
      // No sandbox block was ever written — resume-path task or legacy row.
      await tx((trx) => store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, { tokens_input: 500 }));
      await tx((trx) =>
        store.setTaskSandboxDeletedAt(trx, t.id, USAGE_TOKEN, "2026-05-11T13:00:00.000Z"),
      );
      const row = await tx((trx) => store.getTask(trx, t.id));
      expect(row?.resourceUsage?.sandbox).toBeUndefined();
      expect(row?.resourceUsage?.tokens_input).toBe(500);
    });

    it("setTaskSandboxDeletedAt is idempotent — does not overwrite existing deleted_at", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await claimForUsage(t.id);
      await tx((trx) =>
        store.setTaskResourceUsage(trx, t.id, USAGE_TOKEN, {
          sandbox: {
            backend: "daytona",
            created_at: "2026-05-11T14:00:00.000Z",
            deleted_at: "2026-05-11T14:05:00.000Z",
            provisioned: { cpu: 2, memory_bytes: 2_147_483_648 },
          },
        }),
      );
      // Second call attempts to overwrite — WHERE clause gates on
      // deleted_at IS NULL, so this is a no-op.
      await tx((trx) =>
        store.setTaskSandboxDeletedAt(trx, t.id, USAGE_TOKEN, "2026-05-11T14:30:00.000Z"),
      );
      const row = await tx((trx) => store.getTask(trx, t.id));
      expect(row?.resourceUsage?.sandbox?.deleted_at).toBe("2026-05-11T14:05:00.000Z");
    });

    it("rejects malformed worktree_assignment via raw SQL on read", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, t.id, "planning");
      await writeAsPlanRun(tx, store, t.id, {
        worktreeAssignment: {
          type: "host-path",
          branch: "cogmo/abc",
          worktreePath: "/p",
        },
      });
      await db.execute(
        sql`UPDATE coding_tasks SET worktree_assignment = '{"junk":true}'::jsonb WHERE id = ${t.id}`,
      );
      await expect(tx((trx) => store.getTask(trx, t.id))).rejects.toThrow();
    });

    it("rejects malformed pr_metadata via raw SQL on read", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, t.id, "pushed");
      await db.execute(
        sql`UPDATE coding_tasks SET pr_metadata = '{"junk":true}'::jsonb WHERE id = ${t.id}`,
      );
      await expect(tx((trx) => store.getTask(trx, t.id))).rejects.toThrow();
    });

    it("records a pre-submit verdict on a verifying task its run claims only, and refuses a malformed one", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      const { riskTier: _, ...key } = PASSED_PRESUBMIT_VERDICT;
      const refused = {
        ...key,
        kind: "refused",
        findings: ["ruff: skills/echo/skill.py:1:1: E501 Line too long"],
      } as const;
      await parkCodingTaskAt(tx, store, t.id, "pending_verify");
      expect(await tx((trx) => store.setTaskPresubmitVerdict(trx, t.id, refused))).toEqual({
        kind: "left",
        status: "pending_verify",
      });
      expect((await tx((trx) => store.getTask(trx, t.id)))?.presubmitVerdict).toBeNull();

      await parkCodingTaskAt(tx, store, t.id, "verifying");
      expect(await tx((trx) => store.setTaskPresubmitVerdict(trx, t.id, refused))).toEqual({
        kind: "left",
        status: "verifying",
      });
      await claimAs(t.id, refused.runId);
      expect(await tx((trx) => store.setTaskPresubmitVerdict(trx, t.id, refused))).toEqual({
        kind: "recorded",
      });
      expect((await tx((trx) => store.getTask(trx, t.id)))?.presubmitVerdict).toEqual(refused);
      const overlapping = {
        ...PASSED_PRESUBMIT_VERDICT,
        runId: refused.runId,
        fixPass: refused.fixPass,
      };
      expect(await tx((trx) => store.setTaskPresubmitVerdict(trx, t.id, overlapping))).toEqual({
        kind: "kept",
        verdict: refused,
      });
      expect((await tx((trx) => store.getTask(trx, t.id)))?.presubmitVerdict).toEqual(refused);
      const nextPass = {
        ...PASSED_PRESUBMIT_VERDICT,
        runId: refused.runId,
        fixPass: refused.fixPass + 1,
      };
      expect(await tx((trx) => store.setTaskPresubmitVerdict(trx, t.id, nextPass))).toEqual({
        kind: "recorded",
      });
      await db.execute(
        sql`UPDATE coding_tasks SET presubmit_verdict = ${JSON.stringify(refused)}::jsonb WHERE id = ${t.id}`,
      );

      const shaless = { ...PASSED_PRESUBMIT_VERDICT, sha: null };
      await expect(
        tx((trx) =>
          store.setTaskPresubmitVerdict(trx, t.id, shaless as unknown as PresubmitVerdict),
        ),
      ).rejects.toThrow();
      await parkCodingTaskAt(tx, store, t.id, "pushed");
      expect(
        await tx((trx) => store.setTaskPresubmitVerdict(trx, t.id, PASSED_PRESUBMIT_VERDICT)),
      ).toEqual({ kind: "left", status: "pushed" });
      expect((await tx((trx) => store.getTask(trx, t.id)))?.presubmitVerdict).toEqual(refused);
    });

    it("rejects malformed presubmit_verdict via raw SQL on read", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, t.id, "verifying");
      await db.execute(
        sql`UPDATE coding_tasks SET presubmit_verdict = '{"kind":"passed"}'::jsonb WHERE id = ${t.id}`,
      );
      await expect(tx((trx) => store.getTask(trx, t.id))).rejects.toThrow();
    });

    it("rejects malformed resource_usage via raw SQL on read", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, t.id, "planning");
      await db.execute(
        sql`UPDATE coding_tasks SET resource_usage = '{"junk":true}'::jsonb WHERE id = ${t.id}`,
      );
      await expect(tx((trx) => store.getTask(trx, t.id))).rejects.toThrow();
    });

    it("countActiveTasksForRepo excludes terminal statuses", async () => {
      const repoId = await seedRepo();
      const mkTask = async (status: CodingTaskStatus) => {
        const t = await tx((trx) =>
          store.insertTask(trx, {
            repoId,
            goal: "g",
            triggerSource: "user",
            backend: "claude",
          }),
        );
        if (status !== "queued") await parkCodingTaskAt(tx, store, t.id, status);
      };

      await mkTask("queued");
      await mkTask("planning");
      await mkTask("executing");
      await mkTask("pending_verify");
      await mkTask("pr_open");
      await mkTask("failed");
      await mkTask("cancelled");

      expect(await tx((trx) => store.countActiveTasksForRepo(trx, repoId))).toBe(4);
    });

    it("countActiveTasksForRepo scopes by repo", async () => {
      const a = await seedRepo("a");
      const b = await seedRepo("b");
      await tx((trx) =>
        store.insertTask(trx, {
          repoId: a,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      expect(await tx((trx) => store.countActiveTasksForRepo(trx, a))).toBe(1);
      expect(await tx((trx) => store.countActiveTasksForRepo(trx, b))).toBe(0);
    });

    it("getTask returns null for unknown id", async () => {
      expect(
        await tx((trx) => store.getTask(trx, "019d0000-0000-7000-8000-000000000099")),
      ).toBeUndefined();
    });

    it("supports evolution and signal_pipeline trigger sources with triggerRef", async () => {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "auto-fix",
          triggerSource: "evolution",
          triggerRef: "evo-proposal-123",
          backend: "claude",
        }),
      );
      expect(t.triggerSource).toBe("evolution");
      expect(t.triggerRef).toBe("evo-proposal-123");
    });

    it("conversationId defaults to null when omitted, persists when set", async () => {
      const repoId = await seedRepo();
      const noConv = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      expect(noConv.conversationId).toBeNull();

      const convId = await seedConversation();
      const withConv = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          conversationId: convId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      expect(withConv.conversationId).toBe(convId);
    });

    it("listTasksForConversation returns rows in createdAt DESC order, scoped to the conversation", async () => {
      const repoId = await seedRepo();
      const convA = await seedConversation();
      const convB = await seedConversation();
      const t1 = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          conversationId: convA,
          goal: "first",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      // Separate the two inserts in wall-clock time. This asserts a
      // `createdAt DESC` ordering, and `created_at` defaults to `now()`, which
      // is the transaction timestamp — two transactions inside the same
      // millisecond get identical values and the tie-break is unspecified.
      // UUIDv7 monotonicity doesn't help here because the ordering column
      // isn't the id.
      await new Promise((r) => setTimeout(r, 5));
      const t2 = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          conversationId: convA,
          goal: "second",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          conversationId: convB,
          goal: "other",
          triggerSource: "user",
          backend: "claude",
        }),
      );

      const rowsA = await tx((trx) => store.listTasksForConversation(trx, convA));
      expect(rowsA.map((r) => r.id)).toEqual([t2.id, t1.id]);
      const rowsB = await tx((trx) => store.listTasksForConversation(trx, convB));
      expect(rowsB).toHaveLength(1);
    });

    describe("listTasks", () => {
      it("is empty when there are no tasks", async () => {
        await seedRepo();
        expect(await tx((trx) => store.listTasks(trx))).toEqual([]);
      });

      it("returns every task with its repo's name, newest first", async () => {
        const cogmo = await seedRepo("cogmo");
        const skills = await seedRepo("skills");
        const insert = (repoId: string, goal: string) =>
          tx((trx) =>
            store.insertTask(trx, {
              repoId,
              goal,
              triggerSource: "user",
              backend: "claude",
            }),
          );
        const first = await insert(cogmo, "first");
        // `created_at` is the transaction timestamp; keep the inserts apart.
        await new Promise((r) => setTimeout(r, 5));
        const second = await insert(skills, "second");
        await new Promise((r) => setTimeout(r, 5));
        const third = await insert(cogmo, "third");
        await tx((trx) => store.cancelTaskIfActive(trx, second.id, "user_cancelled"));

        expect(await tx((trx) => store.listTasks(trx))).toEqual([
          {
            id: third.id,
            status: "queued",
            repoName: "cogmo",
            goal: "third",
            installRetryAt: null,
            createdAt: third.createdAt,
          },
          {
            id: second.id,
            status: "cancelled",
            repoName: "skills",
            goal: "second",
            installRetryAt: null,
            createdAt: second.createdAt,
          },
          {
            id: first.id,
            status: "queued",
            repoName: "cogmo",
            goal: "first",
            installRetryAt: null,
            createdAt: first.createdAt,
          },
        ]);
      });
    });
  });

  describe("approvePlanIfPending / cancelTaskIfActive", () => {
    it("approve happy path: status awaiting_approval, plan_approved_at null → stamps", async () => {
      const repoId = await seedRepo();
      const convId = await seedConversation();
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          conversationId: convId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, task.id, "awaiting_approval");

      const result = await tx((trx) =>
        store.approvePlanIfPending(trx, task.id, new Date("2026-04-26T12:00:00Z")),
      );
      expect(result.kind).toBe("approved");
      if (result.kind !== "approved") return;
      expect(result.conversationId).toBe(convId);

      const reloaded = await tx((trx) => store.getTask(trx, task.id));
      expect(reloaded?.planApprovedAt).toBeInstanceOf(Date);
    });

    it("approve double-tap returns already_approved without overwriting the timestamp", async () => {
      const repoId = await seedRepo();
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, task.id, "awaiting_approval");
      const first = new Date("2026-04-26T12:00:00Z");
      const second = new Date("2026-04-26T13:00:00Z");
      await tx((trx) => store.approvePlanIfPending(trx, task.id, first));
      const result = await tx((trx) => store.approvePlanIfPending(trx, task.id, second));

      expect(result.kind).toBe("already_approved");
      if (result.kind !== "already_approved") return;
      expect(result.approvedAt.toISOString()).toBe(first.toISOString());

      const reloaded = await tx((trx) => store.getTask(trx, task.id));
      expect(reloaded?.planApprovedAt?.toISOString()).toBe(first.toISOString());
    });

    it("approve returns not_pending when status is short of awaiting_approval", async () => {
      const repoId = await seedRepo();
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, task.id, "planning");
      const result = await tx((trx) => store.approvePlanIfPending(trx, task.id, new Date()));
      expect(result.kind).toBe("not_pending");
      if (result.kind !== "not_pending") return;
      expect(result.status).toBe("planning");
    });

    it("approve returns not_found for unknown id", async () => {
      const result = await tx((trx) =>
        store.approvePlanIfPending(trx, "019d0000-0000-7000-8000-000000000099", new Date()),
      );
      expect(result.kind).toBe("not_found");
    });

    it("cancel happy path: non-terminal task → status=cancelled with reason", async () => {
      const repoId = await seedRepo();
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, task.id, "awaiting_approval");

      const result = await tx((trx) => store.cancelTaskIfActive(trx, task.id, "user_cancelled"));
      expect(result.kind).toBe("cancelled");

      const reloaded = await tx((trx) => store.getTask(trx, task.id));
      expect(reloaded?.status).toBe("cancelled");
      expect(reloaded?.failureReason).toBe("user_cancelled");
      expect(reloaded?.failureDetail).toBeNull();
    });

    it("transitionTaskStatus: success path swaps status atomically", async () => {
      const repoId = await seedRepo();
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await parkCodingTaskAt(tx, store, task.id, "awaiting_approval");
      await tx((trx) => store.approvePlanIfPending(trx, task.id, new Date()));

      const result = await tx((trx) =>
        store.transitionTaskStatus(trx, task.id, "awaiting_approval", "executing"),
      );
      expect(result.kind).toBe("transitioned");
      expect((await tx((trx) => store.getTask(trx, task.id)))?.status).toBe("executing");
    });

    it("transitionTaskStatus: stale return when current status doesn't match `from`", async () => {
      const repoId = await seedRepo();
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      // Task is in `queued` — try to transition awaiting_approval → executing.
      const result = await tx((trx) =>
        store.transitionTaskStatus(trx, task.id, "awaiting_approval", "executing"),
      );
      expect(result.kind).toBe("stale");
      if (result.kind !== "stale") return;
      expect(result.status).toBe("queued");
      // Status unchanged — no write happened.
      expect((await tx((trx) => store.getTask(trx, task.id)))?.status).toBe("queued");
    });

    it("transitionTaskStatus: not_found for unknown id", async () => {
      const result = await tx((trx) =>
        store.transitionTaskStatus(
          trx,
          "019d0000-0000-7000-8000-000000000099",
          "awaiting_approval",
          "executing",
        ),
      );
      expect(result.kind).toBe("not_found");
    });

    // failTaskIfNonTerminal is the reconcile-on-failure store entry
    // point: a conditional UPDATE that only writes when status is
    // non-terminal. The branches need direct SQL coverage — the
    // unit-level reconcile test stubs the store, so this is where the
    // "conditional UPDATE matches the right rows" contract is pinned.
    it("failTaskIfNonTerminal: flips a planning row to failed and stamps failure_reason", async () => {
      const repoId = await seedRepo();
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await tx((trx) => store.transitionTaskStatus(trx, task.id, "queued", "planning"));

      const result = await tx((trx) =>
        store.failTaskIfNonTerminal(trx, task.id, {
          reason: "run_terminated",
          detail: "inngest run terminated abnormally",
        }),
      );
      expect(result.kind).toBe("failed");

      const reloaded = await tx((trx) => store.getTask(trx, task.id));
      expect(reloaded?.status).toBe("failed");
      expect(reloaded?.failureReason).toBe("run_terminated");
      expect(reloaded?.failureDetail).toBe("inngest run terminated abnormally");
    });

    it("failTaskIfNonTerminal: returns already_terminal without rewriting an already-failed row (preserves original failure_reason)", async () => {
      const repoId = await seedRepo();
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      // Simulate the in-worker catch path winning the race.
      await tx((trx) =>
        store.failTaskIfNonTerminal(trx, task.id, {
          reason: "cli_exit_error",
          detail: "claude exit code 2",
        }),
      );

      const result = await tx((trx) =>
        store.failTaskIfNonTerminal(trx, task.id, {
          reason: "run_terminated",
          detail: "reconcile-injected reason",
        }),
      );
      expect(result.kind).toBe("already_terminal");
      if (result.kind !== "already_terminal") return;
      expect(result.status).toBe("failed");

      const reloaded = await tx((trx) => store.getTask(trx, task.id));
      // The original (worker-supplied) failure wins — reconcile must not
      // stomp on a more accurate one.
      expect(reloaded?.failureReason).toBe("cli_exit_error");
      expect(reloaded?.failureDetail).toBe("claude exit code 2");
    });

    it.each<{ terminal: "pr_open" | "failed" | "cancelled" }>([
      { terminal: "pr_open" },
      { terminal: "failed" },
      { terminal: "cancelled" },
    ])(
      "failTaskIfNonTerminal: returns already_terminal for status=$terminal (no write)",
      async ({ terminal }) => {
        const repoId = await seedRepo(`fail-noop-${terminal}`);
        const task = await tx((trx) =>
          store.insertTask(trx, {
            repoId,
            goal: "g",
            triggerSource: "user",
            backend: "claude",
          }),
        );
        await parkCodingTaskAt(tx, store, task.id, terminal);
        const result = await tx((trx) =>
          store.failTaskIfNonTerminal(trx, task.id, { reason: "unknown", detail: "ignored" }),
        );
        expect(result.kind).toBe("already_terminal");
      },
    );

    it("failTaskIfNonTerminal: not_found for unknown id", async () => {
      const result = await tx((trx) =>
        store.failTaskIfNonTerminal(trx, "019d0000-0000-7000-8000-000000000099", {
          reason: "unknown",
          detail: "x",
        }),
      );
      expect(result.kind).toBe("not_found");
    });

    it("cancel on terminal task returns already_terminal without rewriting", async () => {
      const repoId = await seedRepo();
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await tx((trx) =>
        store.failTaskIfNonTerminal(trx, task.id, {
          reason: "cli_exit_error",
          detail: "claude exit code 2",
        }),
      );

      const result = await tx((trx) => store.cancelTaskIfActive(trx, task.id, "user_cancelled"));
      expect(result.kind).toBe("already_terminal");
      if (result.kind !== "already_terminal") return;
      expect(result.status).toBe("failed");

      const reloaded = await tx((trx) => store.getTask(trx, task.id));
      // Original failure preserved — cancel didn't overwrite it.
      expect(reloaded?.status).toBe("failed");
      expect(reloaded?.failureReason).toBe("cli_exit_error");
      expect(reloaded?.failureDetail).toBe("claude exit code 2");
    });
  });

  describe("getCodingAutoapproveModeForTask", () => {
    async function seedTaskWithProfile(autoapprove: "off" | "on"): Promise<string> {
      const repoId = await seedRepo(`repo-${Math.random().toString(36).slice(2)}`);
      const user = await tx((trx) => agentStore.createUser(trx));
      const profile = await tx((trx) =>
        agentStore
          .createProfile(trx, {
            userId: user.id,
            name: `prof-${Math.random().toString(36).slice(2)}`,
            basePrompt: "x",
            model: "claude-haiku-4-5-20251001",
            toolSet: [],
          })
          .then(expectOk),
      );
      if (autoapprove === "on") {
        await tx((trx) =>
          agentStore.updateProfile(trx, profile.id, { codingAutoapproveMode: "on" }).then(expectOk),
        );
      }
      const conv = await tx((trx) =>
        agentStore.createConversation(trx, {
          userId: user.id,
          profileId: profile.id,
          isPrivate: true,
        }),
      );
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          conversationId: conv.id,
          goal: "x",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      return task.id;
    }

    it("returns 'on' when the joined profile has autoapprove enabled", async () => {
      const taskId = await seedTaskWithProfile("on");
      const mode = await tx((trx) => store.getCodingAutoapproveModeForTask(trx, taskId));
      expect(mode).toBe("on");
    });

    it("returns 'off' (the default) when the profile hasn't been toggled", async () => {
      const taskId = await seedTaskWithProfile("off");
      const mode = await tx((trx) => store.getCodingAutoapproveModeForTask(trx, taskId));
      expect(mode).toBe("off");
    });

    it("returns null when the task has no conversation (evolution / signal-pipeline triggers)", async () => {
      const repoId = await seedRepo(`repo-${Math.random().toString(36).slice(2)}`);
      const task = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "x",
          triggerSource: "evolution",
          backend: "claude",
        }),
      );
      const mode = await tx((trx) => store.getCodingAutoapproveModeForTask(trx, task.id));
      expect(mode).toBeNull();
    });

    it("returns null for a task id that doesn't exist", async () => {
      const mode = await tx((trx) =>
        store.getCodingAutoapproveModeForTask(trx, "00000000-0000-7000-8000-deadbeef0000"),
      );
      expect(mode).toBeNull();
    });
  });
  describe("per-state CHECKs", () => {
    /** PR metadata written past the store's guard, so a CHECK alone decides. */
    function writePrMetadata(id: string) {
      const metadata = JSON.stringify(PARKED_PR_METADATA);
      return db.execute(
        sql`UPDATE coding_tasks SET pr_metadata = ${metadata}::jsonb WHERE id = ${id}`,
      );
    }

    /** The CHECK a rejected write names; the rejection itself when it is not a CHECK violation. */
    async function violatedCheck(promise: Promise<unknown>): Promise<string | undefined> {
      try {
        await promise;
      } catch (err: unknown) {
        const pg = findPgErrorByCode(err, ["23514"]);
        if (pg) return pg.constraint ?? pg.constraint_name;
        throw err;
      }
      throw new Error("expected the write to be refused");
    }

    async function seedTask(): Promise<string> {
      const repoId = await seedRepo();
      const row = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      return row.id;
    }

    it("refuses failed without a reason, and a reason on a live task", async () => {
      const id = await seedTask();
      expect(
        await violatedCheck(
          db.execute(sql`UPDATE coding_tasks SET status = 'failed' WHERE id = ${id}`),
        ),
      ).toBe("chk_coding_tasks_reason_with_end");
      expect(
        await violatedCheck(
          db.execute(
            sql`UPDATE coding_tasks SET status = 'planning', failure_reason = 'unknown' WHERE id = ${id}`,
          ),
        ),
      ).toBe("chk_coding_tasks_reason_with_end");
    });

    it("refuses a detail without a reason", async () => {
      const id = await seedTask();
      expect(
        await violatedCheck(
          db.execute(sql`UPDATE coding_tasks SET failure_detail = 'x' WHERE id = ${id}`),
        ),
      ).toBe("chk_coding_tasks_detail_with_reason");
    });

    it("holds a usage reset only with usage_limited, which may have none", async () => {
      const id = await seedTask();
      const set = (status: string, reason: string | null, reset: string | null) =>
        db.execute(
          sql`UPDATE coding_tasks SET status = ${status}::coding_task_status, failure_reason = ${reason}::coding_task_failure_reason, usage_resets_at = ${reset}::timestamptz WHERE id = ${id}`,
        );
      const RESET = "2026-12-30T20:05:00Z";
      expect(await violatedCheck(set("planning", null, RESET))).toBe(
        "chk_coding_tasks_usage_reset",
      );
      expect(await violatedCheck(set("failed", "cli_exit_error", RESET))).toBe(
        "chk_coding_tasks_usage_reset",
      );
      await set("failed", "usage_limited", null);
      await set("failed", "usage_limited", RESET);
      expect((await tx((trx) => store.getTask(trx, id)))?.usageResetsAt).toEqual(new Date(RESET));
    });

    it("refuses lifecycle data on a queued task", async () => {
      const id = await seedTask();
      expect(
        await violatedCheck(
          db.update(codingTasks).set({ plan: "1. step" }).where(eq(codingTasks.id, id)),
        ),
      ).toBe("chk_coding_tasks_queued_bare");
      expect(
        await violatedCheck(
          db.update(codingTasks).set({ sessionId: "sess" }).where(eq(codingTasks.id, id)),
        ),
      ).toBe("chk_coding_tasks_queued_bare");
      const verdict = JSON.stringify(PASSED_PRESUBMIT_VERDICT);
      expect(
        await violatedCheck(
          db.execute(
            sql`UPDATE coding_tasks SET presubmit_verdict = ${verdict}::jsonb WHERE id = ${id}`,
          ),
        ),
      ).toBe("chk_coding_tasks_queued_bare");
    });

    describe("a skill draft's task", () => {
      async function seedDraftTask(): Promise<string> {
        const repoId = await seedRepo("skills");
        const { row } = await tx((trx) =>
          store.insertOrRecoverTask(trx, {
            repoId,
            goal: "g",
            triggerSource: "skill_draft",
            triggerRef: "draft-1",
            backend: "claude",
            idempotencyKey: "skill-draft:draft-1:1:1",
          }),
        );
        return row.id;
      }

      it("names its draft and its key, and no conversation", async () => {
        const id = await seedDraftTask();
        const conversationId = await seedConversation();
        for (const wrong of [
          sql`trigger_ref = NULL`,
          sql`idempotency_key = NULL`,
          sql`conversation_id = ${conversationId}`,
        ]) {
          expect(
            await violatedCheck(db.execute(sql`UPDATE coding_tasks SET ${wrong} WHERE id = ${id}`)),
          ).toBe("chk_coding_tasks_draft_shape");
        }
      });

      it("alone carries a seed", async () => {
        const seed = JSON.stringify({ from: null, findings: "ruff: E501" });
        const set = (id: string) =>
          db.execute(sql`UPDATE coding_tasks SET seed = ${seed}::jsonb WHERE id = ${id}`);

        await set(await seedDraftTask());
        expect(await violatedCheck(set(await seedTask()))).toBe("chk_coding_tasks_seed_from_draft");
      });

      it("is found by its draft, the latest that published among them", async () => {
        const repoId = await seedRepo("skills");
        const attempt = async (triggerRef: string, n: number) => {
          const { row } = await tx((trx) =>
            store.insertOrRecoverTask(trx, {
              repoId,
              goal: "g",
              triggerSource: "skill_draft",
              triggerRef,
              backend: "claude",
              idempotencyKey: `skill-draft:${triggerRef}:${n}`,
            }),
          );
          await parkCodingTaskAt(tx, store, row.id, "failed");
          return row.id;
        };
        const publish = (id: string) =>
          db
            .update(codingTasks)
            .set({ publishedCommit: { commitSha: "a".repeat(40), treeSha: "b".repeat(40) } })
            .where(eq(codingTasks.id, id));
        const ids = [await attempt("d1", 1), await attempt("d1", 2), await attempt("d1", 3)];
        const other = await attempt("d2", 1);
        const lastPublished = () => tx((trx) => store.getLastPublishedDraftTaskId(trx, "d1"));

        expect(await tx((trx) => store.listDraftTaskIds(trx, "d1"))).toEqual(ids);
        expect(await lastPublished()).toBeUndefined();

        for (const id of [...ids.slice(0, 2), other]) await publish(id);
        expect(await lastPublished()).toBe(ids[1]);
      });

      it("takes only its own draft/ branch", async () => {
        const id = await seedDraftTask();
        await parkCodingTaskAt(tx, store, id, "planning");
        const name = (branch: string) =>
          writeAsPlanRun(tx, store, id, {
            worktreeAssignment: {
              type: "host-path",
              branch,
              worktreePath: "/worktrees/skills/t",
            },
          });
        // The name a release without drafts derives, and another task's.
        for (const branch of [
          `cogmo/${id.replaceAll("-", "").slice(0, 12)}`,
          `cogmo/${id}`,
          "draft/019e0df3-be2c-78b2-a392-c19ef36d1ff4",
        ]) {
          expect(await violatedCheck(name(branch))).toBe("chk_coding_tasks_draft_shape");
        }
        await name(`draft/${id}`);
      });
    });

    it("refuses awaiting_approval without a plan", async () => {
      const id = await seedTask();
      await parkCodingTaskAt(tx, store, id, "planning");
      expect(
        await violatedCheck(
          tx((trx) => store.transitionTaskStatus(trx, id, "planning", "awaiting_approval")),
        ),
      ).toBe("chk_coding_tasks_plan_at_gate");
    });

    it("refuses executing without an approval", async () => {
      const id = await seedTask();
      await parkCodingTaskAt(tx, store, id, "awaiting_approval");
      expect(
        await violatedCheck(
          tx((trx) => store.transitionTaskStatus(trx, id, "awaiting_approval", "executing")),
        ),
      ).toBe("chk_coding_tasks_approval_after_gate");
    });

    it("refuses pr_open without PR metadata, and PR metadata before the push", async () => {
      const id = await seedTask();
      await parkCodingTaskAt(tx, store, id, "planning");
      expect(await violatedCheck(writePrMetadata(id))).toBe(
        "chk_coding_tasks_pr_metadata_after_push",
      );
      await parkCodingTaskAt(tx, store, id, "pushed");
      expect(
        await violatedCheck(tx((trx) => store.transitionTaskStatus(trx, id, "pushed", "pr_open"))),
      ).toBe("chk_coding_tasks_pr_metadata_after_push");
    });

    it("holds a published commit only past the gate, and only of its shape", async () => {
      const id = await seedTask();
      const published = { commitSha: "a".repeat(40), treeSha: "b".repeat(40) };
      const setPublished = () =>
        db.execute(
          sql`UPDATE coding_tasks SET published_commit = ${JSON.stringify(published)}::jsonb WHERE id = ${id}`,
        );
      expect(await violatedCheck(setPublished())).toBe("chk_coding_tasks_queued_bare");
      await parkCodingTaskAt(tx, store, id, "planning");
      expect(await violatedCheck(setPublished())).toBe("chk_coding_tasks_published_after_gate");
      await parkCodingTaskAt(tx, store, id, "verifying");
      await setPublished();
      expect((await tx((trx) => store.getTask(trx, id)))?.publishedCommit).toEqual(published);
      await db.execute(
        sql`UPDATE coding_tasks SET published_commit = '{"commitSha":"x"}'::jsonb WHERE id = ${id}`,
      );
      await expect(tx((trx) => store.getTask(trx, id))).rejects.toThrow();
    });

    it("holds an install's next try on no queued task, and lists it", async () => {
      const id = await seedTask();
      const installRetryAt = new Date("2026-12-25T12:00:00.000Z");
      const setRetry = () =>
        db.execute(
          sql`UPDATE coding_tasks SET install_retry_at = ${installRetryAt.toISOString()} WHERE id = ${id}`,
        );
      expect(await violatedCheck(setRetry())).toBe("chk_coding_tasks_queued_bare");
      await parkCodingTaskAt(tx, store, id, "verifying");
      await setRetry();
      expect(await tx((trx) => store.listTasks(trx))).toEqual([
        expect.objectContaining({ id, installRetryAt }),
      ]);
    });

    it("holds verify output only from verifying on", async () => {
      const id = await seedTask();
      const setOutput = () =>
        db.execute(sql`UPDATE coding_tasks SET verify_output = 'PASS' WHERE id = ${id}`);
      await parkCodingTaskAt(tx, store, id, "pending_verify");
      expect(await violatedCheck(setOutput())).toBe("chk_coding_tasks_verify_output_with_verify");
      await parkCodingTaskAt(tx, store, id, "verifying");
      await setOutput();
      await parkCodingTaskAt(tx, store, id, "pr_open");
      expect((await tx((trx) => store.getTask(trx, id)))?.verifyOutput).toBe("PASS");
    });

    it("setOwnedTaskFields writes verify output under the run's token only", async () => {
      const id = await seedTask();
      await parkCodingTaskAt(tx, store, id, "verifying");
      await claimAs(id, "verify-run-1");
      expect(
        await tx((trx) => store.setOwnedTaskFields(trx, id, "verify-run-2", { verifyOutput: "x" })),
      ).toEqual({ kind: "left", via: "moved", status: "verifying" });
      expect(
        await tx((trx) =>
          store.setOwnedTaskFields(trx, id, "verify-run-1", { verifyOutput: "ok" }),
        ),
      ).toEqual({ kind: "written" });
      expect((await tx((trx) => store.getTask(trx, id)))?.verifyOutput).toBe("ok");
    });

    describe("attachTaskPr", () => {
      const other = {
        ...PARKED_PR_METADATA,
        number: 2,
        url: "https://github.com/user/cogmo/pull/2",
      };
      const attach = (id: string, metadata = PARKED_PR_METADATA) =>
        tx((trx) => store.attachTaskPr(trx, id, metadata));
      const held = async (id: string) =>
        (await tx((trx) => store.getTask(trx, id)))?.prMetadata ?? null;

      it.each<CodingTaskStatus>(["pushed", "failed", "cancelled"])(
        "attaches a PR to a %s task holding none, then reads the same PR as already",
        async (status) => {
          const id = await seedTask();
          await parkCodingTaskAt(tx, store, id, "pushed");
          if (status !== "pushed") await parkCodingTaskAt(tx, store, id, status);
          expect(await attach(id)).toEqual({ kind: "attached" });
          expect(await attach(id)).toEqual({ kind: "already" });
          expect(await held(id)).toEqual(PARKED_PR_METADATA);
        },
      );

      it("never overwrites another PR", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "pr_open");
        expect(await attach(id, other)).toEqual({ kind: "conflict", heldNumber: 1 });
        expect(await held(id)).toEqual(PARKED_PR_METADATA);
      });

      it("refuses a task before the push, and a missing one", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "verifying");
        expect(await attach(id)).toEqual({ kind: "not_attachable", status: "verifying" });
        expect(await held(id)).toBeNull();
        expect(await attach("019d0000-0000-7000-8000-000000000099")).toEqual({
          kind: "not_attachable",
          status: null,
        });
      });
    });

    describe("the fix passes", () => {
      const KEY = {
        runId: REFUSED_PRESUBMIT_VERDICT.runId,
        fixPass: REFUSED_PRESUBMIT_VERDICT.fixPass,
      };
      const row = async (id: string) =>
        expectDefined(await tx((trx) => store.getTask(trx, id)), "task");
      const setPasses = (id: string, n: number) =>
        db.execute(sql`UPDATE coding_tasks SET presubmit_fix_passes = ${n} WHERE id = ${id}`);

      it("a new task starts at 0 passes", async () => {
        expect((await row(await seedTask())).presubmitFixPasses).toBe(0);
      });

      it("holds the count between 0 and PRESUBMIT_FIX_PASSES", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "verifying");
        await setPasses(id, PRESUBMIT_FIX_PASSES);
        expect(await violatedCheck(setPasses(id, PRESUBMIT_FIX_PASSES + 1))).toBe(
          "chk_coding_tasks_fix_passes_bound",
        );
        expect(await violatedCheck(setPasses(id, -1))).toBe("chk_coding_tasks_fix_passes_bound");
      });

      it("refuses a count on a queued task", async () => {
        const id = await seedTask();
        expect(await violatedCheck(setPasses(id, 1))).toBe("chk_coding_tasks_queued_bare");
      });

      it("refuses pending_fix with no refused verdict or failed suite, or no granted pass", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "verifying");
        await claimAs(id, KEY.runId);
        const toPendingFix = sql`UPDATE coding_tasks SET status = 'pending_fix', presubmit_fix_passes = 1 WHERE id = ${id}`;
        expect(await violatedCheck(db.execute(toPendingFix))).toBe("chk_coding_tasks_fix_owed");
        await tx((trx) => store.setTaskPresubmitVerdict(trx, id, PASSED_PRESUBMIT_VERDICT));
        expect(await violatedCheck(db.execute(toPendingFix))).toBe("chk_coding_tasks_fix_owed");
        // The first verdict for a run and pass stands; clear it to store the refusal.
        await db.execute(sql`UPDATE coding_tasks SET presubmit_verdict = NULL WHERE id = ${id}`);
        await tx((trx) => store.setTaskPresubmitVerdict(trx, id, REFUSED_PRESUBMIT_VERDICT));
        expect(
          await violatedCheck(
            db.execute(sql`UPDATE coding_tasks SET status = 'pending_fix' WHERE id = ${id}`),
          ),
        ).toBe("chk_coding_tasks_fix_owed");
        await db.execute(toPendingFix);
        expect((await row(id)).status).toBe("pending_fix");
      });

      it("holds pending_fix on findings of the pass before alone, and on neither of an earlier one", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "verifying");
        const toPendingFix = (passes: number) =>
          db.execute(
            sql`UPDATE coding_tasks SET status = 'pending_fix', presubmit_fix_passes = ${passes} WHERE id = ${id}`,
          );
        const findings = JSON.stringify(FAILED_SUITE_FINDINGS);
        const verdict = JSON.stringify(REFUSED_PRESUBMIT_VERDICT);
        await db.execute(
          sql`UPDATE coding_tasks SET verify_findings = ${findings}::jsonb, presubmit_verdict = ${verdict}::jsonb WHERE id = ${id}`,
        );
        expect(await violatedCheck(toPendingFix(2))).toBe("chk_coding_tasks_fix_owed");
        await db.execute(sql`UPDATE coding_tasks SET presubmit_verdict = NULL WHERE id = ${id}`);
        await toPendingFix(1);
        expect((await row(id)).verifyFindings).toEqual(FAILED_SUITE_FINDINGS);
      });

      it("holds findings only past the gate", async () => {
        const id = await seedTask();
        const setFindings = () =>
          db.execute(
            sql`UPDATE coding_tasks SET verify_findings = ${JSON.stringify(FAILED_SUITE_FINDINGS)}::jsonb WHERE id = ${id}`,
          );
        expect(await violatedCheck(setFindings())).toBe("chk_coding_tasks_queued_bare");
        await parkCodingTaskAt(tx, store, id, "planning");
        expect(await violatedCheck(setFindings())).toBe("chk_coding_tasks_published_after_gate");
      });

      it.each([
        {
          name: "grants the next pass on this run's failed suite at its pass",
          key: KEY,
          moves: true,
        },
        { name: "refuses another run's", key: { ...KEY, runId: "verify-run-2" }, moves: false },
        { name: "refuses another pass's", key: { ...KEY, fixPass: 1 }, moves: false },
      ])("transitionTaskPendingFix $name findings", async ({ key, moves }) => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "verifying");
        await claimAs(id, key.runId);
        await setPasses(id, key.fixPass);
        await tx((trx) =>
          store.setOwnedTaskFields(trx, id, key.runId, {
            verifyFindings: { ...FAILED_SUITE_FINDINGS, runId: KEY.runId },
          }),
        );

        expect((await tx((trx) => store.transitionTaskPendingFix(trx, id, key))).kind).toBe(
          moves ? "transitioned" : "stale",
        );
        expect((await row(id)).status).toBe(moves ? "pending_fix" : "verifying");
      });

      it("holds the plan and its approval at pending_fix", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "pending_fix");
        expect(
          await violatedCheck(
            db.execute(sql`UPDATE coding_tasks SET plan = NULL WHERE id = ${id}`),
          ),
        ).toBe("chk_coding_tasks_plan_at_gate");
        expect(
          await violatedCheck(
            db.execute(sql`UPDATE coding_tasks SET plan_approved_at = NULL WHERE id = ${id}`),
          ),
        ).toBe("chk_coding_tasks_approval_after_gate");
        expect(await violatedCheck(writePrMetadata(id))).toBe(
          "chk_coding_tasks_pr_metadata_after_push",
        );
      });

      it("transitionTaskPendingFix grants the next pass on the run's own refusal at its pass, clearing the verify output", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "verifying");
        await claimAs(id, KEY.runId);
        await tx((trx) => store.setTaskPresubmitVerdict(trx, id, REFUSED_PRESUBMIT_VERDICT));
        await tx((trx) => store.setOwnedTaskFields(trx, id, KEY.runId, { verifyOutput: "PASS" }));

        expect(await tx((trx) => store.transitionTaskPendingFix(trx, id, KEY))).toEqual({
          kind: "transitioned",
        });
        expect(await row(id)).toMatchObject({
          status: "pending_fix",
          presubmitFixPasses: 1,
          verifyOutput: null,
        });
        expect(await tx((trx) => store.transitionTaskPendingFix(trx, id, KEY))).toEqual({
          kind: "stale",
          status: "pending_fix",
          fixPasses: 1,
          failureReason: null,
          claimedByRunId: KEY.runId,
        });
      });

      it.each([
        { name: "another run's refusal", key: { ...KEY, runId: "verify-run-2" }, verdict: {} },
        { name: "another pass's refusal", key: { ...KEY, fixPass: 1 }, verdict: {} },
        {
          name: "a verdict that is not a refusal",
          key: KEY,
          verdict: { kind: "passed", riskTier: "auto", findings: undefined },
        },
      ])("transitionTaskPendingFix refuses $name", async ({ key, verdict }) => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "verifying");
        await claimAs(id, key.runId);
        const stored = JSON.stringify({ ...REFUSED_PRESUBMIT_VERDICT, ...verdict });
        await db.execute(
          sql`UPDATE coding_tasks SET presubmit_verdict = ${stored}::jsonb WHERE id = ${id}`,
        );

        expect(await tx((trx) => store.transitionTaskPendingFix(trx, id, key))).toEqual({
          kind: "stale",
          status: "verifying",
          fixPasses: 0,
          failureReason: null,
          claimedByRunId: key.runId,
        });
        expect((await row(id)).status).toBe("verifying");
      });

      it("transitionTaskPendingFix refuses another claimant's row", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "verifying");
        await claimAs(id, KEY.runId);
        await tx((trx) => store.setTaskPresubmitVerdict(trx, id, REFUSED_PRESUBMIT_VERDICT));
        await claimAs(id, "verify-run-2");

        expect(await tx((trx) => store.transitionTaskPendingFix(trx, id, KEY))).toEqual({
          kind: "stale",
          status: "verifying",
          fixPasses: 0,
          failureReason: null,
          claimedByRunId: "verify-run-2",
        });
      });

      it("transitionTaskPendingFix refuses a count other than the run's pass, and a task past verifying", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "verifying");
        await claimAs(id, KEY.runId);
        await tx((trx) => store.setTaskPresubmitVerdict(trx, id, REFUSED_PRESUBMIT_VERDICT));
        await setPasses(id, 1);
        expect(await tx((trx) => store.transitionTaskPendingFix(trx, id, KEY))).toMatchObject({
          kind: "stale",
          status: "verifying",
          fixPasses: 1,
        });
        await setPasses(id, 0);
        await tx((trx) => store.cancelTaskIfActive(trx, id, "user_cancelled"));
        expect(await tx((trx) => store.transitionTaskPendingFix(trx, id, KEY))).toEqual({
          kind: "stale",
          status: "cancelled",
          fixPasses: 0,
          failureReason: "user_cancelled",
          claimedByRunId: KEY.runId,
        });
      });

      it("a pass-keyed claim matches the count: the fix claim, then the next verify claim", async () => {
        const id = await seedTask();
        await parkCodingTaskAt(tx, store, id, "pending_fix");
        const claim = (from: CodingTaskStatus, to: "executing" | "verifying", n: number) =>
          tx((trx) =>
            store.transitionTaskStatus(trx, id, from, to, { claim: "run-1", fixPasses: n }),
          );

        // The hand-back leaves the verify run's token on the row.
        expect(await claim("pending_fix", "executing", 0)).toEqual({
          kind: "stale",
          status: "pending_fix",
          claimedByRunId: REFUSED_PRESUBMIT_VERDICT.runId,
        });
        expect(await claim("pending_fix", "executing", 1)).toEqual({ kind: "transitioned" });
        await tx((trx) => store.transitionTaskStatus(trx, id, "executing", "pending_verify"));
        expect(await claim("pending_verify", "verifying", 0)).toMatchObject({ kind: "stale" });
        expect(await claim("pending_verify", "verifying", 1)).toEqual({ kind: "transitioned" });
        expect(await row(id)).toMatchObject({ status: "verifying", presubmitFixPasses: 1 });
      });
    });
  });

  describe("addTaskResourceUsage", () => {
    async function seedPlanning(): Promise<string> {
      const repoId = await seedRepo();
      const t = await tx((trx) =>
        store.insertTask(trx, {
          repoId,
          goal: "g",
          triggerSource: "user",
          backend: "claude",
        }),
      );
      await claimForUsage(t.id);
      return t.id;
    }
    const usageOf = async (id: string) =>
      (await tx((trx) => store.getTask(trx, id)))?.resourceUsage ?? null;

    it("sums each counter with the row's in one write, keeping the other keys", async () => {
      const id = await seedPlanning();
      await tx((trx) =>
        store.setTaskResourceUsage(trx, id, USAGE_TOKEN, {
          tokens_input: 100,
          tokens_output: 20,
          cost_usd: 0.05,
          memory_bytes: { managed: 1, user: 2, project: 3 },
        }),
      );

      await tx((trx) =>
        store.addTaskResourceUsage(
          trx,
          id,
          USAGE_TOKEN,
          { tokens_input: 40, tokens_output: 7, cost_usd: 0.1 },
          1,
        ),
      );

      expect(await usageOf(id)).toEqual({
        tokens_input: 140,
        tokens_output: 27,
        cost_usd: 0.15,
        memory_bytes: { managed: 1, user: 2, project: 3 },
        counted_fix_pass: 1,
      });
    });

    it("reads a null column, or a missing counter, as 0", async () => {
      const id = await seedPlanning();
      await tx((trx) => store.addTaskResourceUsage(trx, id, USAGE_TOKEN, { tokens_output: 5 }, 1));
      await tx((trx) =>
        store.addTaskResourceUsage(trx, id, USAGE_TOKEN, { tokens_input: 3, tokens_output: 5 }, 2),
      );

      expect(await usageOf(id)).toEqual({
        tokens_input: 3,
        tokens_output: 10,
        counted_fix_pass: 2,
      });
    });

    it("leaves the counters as they are for an empty patch", async () => {
      const id = await seedPlanning();
      await tx((trx) => store.setTaskResourceUsage(trx, id, USAGE_TOKEN, { tokens_input: 3 }));
      await tx((trx) => store.addTaskResourceUsage(trx, id, USAGE_TOKEN, {}, 1));

      expect(await usageOf(id)).toEqual({ tokens_input: 3, counted_fix_pass: 1 });
    });

    it("adds a pass's usage once: a second add for the same pass changes nothing, a later pass adds", async () => {
      const id = await seedPlanning();
      await tx((trx) =>
        store.setTaskResourceUsage(trx, id, USAGE_TOKEN, { tokens_input: 100, cost_usd: 0.5 }),
      );
      const pass1 = { tokens_input: 40, cost_usd: 0.25 };

      await tx((trx) => store.addTaskResourceUsage(trx, id, USAGE_TOKEN, pass1, 1));
      expect(await tx((trx) => store.addTaskResourceUsage(trx, id, USAGE_TOKEN, pass1, 1))).toEqual(
        {
          kind: "already_counted",
        },
      );
      expect(await usageOf(id)).toMatchObject({ tokens_input: 140, cost_usd: 0.75 });

      expect(
        await tx((trx) => store.addTaskResourceUsage(trx, id, USAGE_TOKEN, { tokens_input: 2 }, 2)),
      ).toEqual({
        kind: "added",
      });
      expect(await usageOf(id)).toMatchObject({
        tokens_input: 142,
        cost_usd: 0.75,
        counted_fix_pass: 2,
      });
    });

    it("refuses a run that no longer owns the task, reporting where it went", async () => {
      const id = await seedPlanning();
      await tx((trx) => store.cancelTaskIfActive(trx, id, "user_cancelled"));

      expect(
        await tx((trx) => store.addTaskResourceUsage(trx, id, USAGE_TOKEN, { tokens_input: 2 }, 1)),
      ).toEqual({ kind: "left", via: "ended", status: "cancelled" });
      expect(
        await tx((trx) =>
          store.addTaskResourceUsage(trx, id, "another@run", { tokens_input: 2 }, 1),
        ),
      ).toEqual({ kind: "left", via: "ended", status: "cancelled" });
      expect(await usageOf(id)).toBeNull();
    });

    it("rejects a counter outside the session's", async () => {
      const id = await seedPlanning();
      await expect(
        // @ts-expect-error: intentionally invalid input — verifies runtime Zod rejection
        tx((trx) => store.addTaskResourceUsage(trx, id, USAGE_TOKEN, { cpu_seconds: 1 }, 1)),
      ).rejects.toThrow();
    });
  });
});

describe("run-token ownership", () => {
  const TOKEN = "coding-task-start-t@run-1";
  const FAILURE = { reason: "unexpected_error", detail: "boom" } as const;

  async function claimedTask(): Promise<string> {
    const repoId = await seedRepo();
    const t = await tx((trx) =>
      store.insertTask(trx, { repoId, goal: "g", triggerSource: "user", backend: "claude" }),
    );
    const claim = await tx((trx) =>
      store.transitionTaskStatus(trx, t.id, "queued", "planning", { claim: TOKEN }),
    );
    expect(claim).toEqual({ kind: "transitioned" });
    return t.id;
  }

  /** A claimed task with the plan its gate requires. */
  async function plannedTask(): Promise<string> {
    const id = await claimedTask();
    await tx((trx) => store.setOwnedTaskFields(trx, id, TOKEN, { plan: "1. step" }));
    return id;
  }

  it("getTaskClaim reads the status and the token the claim stamped", async () => {
    const id = await claimedTask();

    expect(await tx((trx) => store.getTaskClaim(trx, id))).toEqual({
      status: "planning",
      claimedByRunId: TOKEN,
    });
    expect(
      await tx((trx) => store.getTaskClaim(trx, "019d0000-0000-7000-8000-00000000dead")),
    ).toBeUndefined();
  });

  it("transitionTaskStatus with a claimant moves only the claimant's row", async () => {
    const id = await plannedTask();

    const other = await tx((trx) =>
      store.transitionTaskStatus(trx, id, "planning", "awaiting_approval", {
        claimant: "other@run-2",
      }),
    );
    expect(other).toEqual({ kind: "stale", status: "planning", claimedByRunId: TOKEN });

    const own = await tx((trx) =>
      store.transitionTaskStatus(trx, id, "planning", "awaiting_approval", { claimant: TOKEN }),
    );
    expect(own).toEqual({ kind: "transitioned" });
  });

  it("setOwnedTaskFields writes under the token and reports where the task went otherwise", async () => {
    const id = await claimedTask();

    expect(
      await tx((trx) => store.setOwnedTaskFields(trx, id, TOKEN, { sessionId: "sess-1" })),
    ).toEqual({ kind: "written" });
    expect((await tx((trx) => store.getTask(trx, id)))?.sessionId).toBe("sess-1");

    expect(
      await tx((trx) => store.setOwnedTaskFields(trx, id, "other@run-2", { plan: "p" })),
    ).toEqual({ kind: "left", via: "moved", status: "planning" });
    await tx((trx) => store.cancelTaskIfActive(trx, id, "user_cancelled"));
    expect(await tx((trx) => store.setOwnedTaskFields(trx, id, TOKEN, { plan: "p" }))).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
    expect((await tx((trx) => store.getTask(trx, id)))?.plan).toBeNull();
  });

  it("failTaskIfOwned fails the owned row, then reads its own landed write as ours", async () => {
    const id = await claimedTask();

    expect(await tx((trx) => store.failTaskIfOwned(trx, id, TOKEN, FAILURE))).toEqual({
      kind: "failed",
    });
    const failed = await tx((trx) => store.getTask(trx, id));
    expect(failed?.status).toBe("failed");
    expect(failed?.failureReason).toBe("unexpected_error");

    // A retry whose first write committed.
    expect(
      await tx((trx) =>
        store.failTaskIfOwned(trx, id, TOKEN, { reason: "cli_exit_error", detail: "x" }),
      ),
    ).toEqual({ kind: "ours", reason: "unexpected_error" });
    // Another run's token sees a task that ended.
    expect(await tx((trx) => store.failTaskIfOwned(trx, id, "other@run-2", FAILURE))).toEqual({
      kind: "left",
      via: "ended",
      status: "failed",
    });
  });

  it("failTaskIfOwned leaves a parked or cancelled task alone", async () => {
    const id = await plannedTask();
    await tx((trx) =>
      store.transitionTaskStatus(trx, id, "planning", "awaiting_approval", { claimant: TOKEN }),
    );

    expect(await tx((trx) => store.failTaskIfOwned(trx, id, TOKEN, FAILURE))).toEqual({
      kind: "left",
      via: "moved",
      status: "awaiting_approval",
    });
    await tx((trx) => store.cancelTaskIfActive(trx, id, "user_cancelled"));
    expect(await tx((trx) => store.failTaskIfOwned(trx, id, TOKEN, FAILURE))).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
    expect(
      await tx((trx) =>
        store.failTaskIfOwned(trx, "019d0000-0000-7000-8000-00000000dead", TOKEN, FAILURE),
      ),
    ).toEqual({ kind: "not_found" });
  });

  it("failTaskAtTrigger fails only the exact pending state the trigger names", async () => {
    const repoId = await seedRepo();
    const queued = await tx((trx) =>
      store.insertTask(trx, { repoId, goal: "g", triggerSource: "user", backend: "claude" }),
    );
    expect(
      await tx((trx) => store.failTaskAtTrigger(trx, queued.id, { status: "queued" }, FAILURE)),
    ).toEqual({ kind: "failed" });

    const parked = await tx((trx) =>
      store.insertTask(trx, { repoId, goal: "g", triggerSource: "user", backend: "claude" }),
    );
    await parkCodingTaskAt(tx, store, parked.id, "awaiting_approval");
    const approvedAt = new Date("2026-12-01T10:00:00.000Z");
    await tx((trx) => store.approvePlanIfPending(trx, parked.id, approvedAt));
    const earlier = new Date(approvedAt.getTime() - 1000);
    expect(
      await tx((trx) =>
        store.failTaskAtTrigger(
          trx,
          parked.id,
          { status: "awaiting_approval", approvedAt: earlier },
          FAILURE,
        ),
      ),
    ).toEqual({ kind: "not_at_trigger" });
    expect(
      await tx((trx) => store.failTaskAtTrigger(trx, parked.id, { status: "queued" }, FAILURE)),
    ).toEqual({ kind: "not_at_trigger" });
    expect((await tx((trx) => store.getTask(trx, parked.id)))?.status).toBe("awaiting_approval");
    expect(
      await tx((trx) =>
        store.failTaskAtTrigger(
          trx,
          parked.id,
          { status: "awaiting_approval", approvedAt },
          FAILURE,
        ),
      ),
    ).toEqual({ kind: "failed" });
  });

  it("listTasksForCutover lists non-terminal tasks created before the bound, oldest first", async () => {
    const repoId = await seedRepo();
    const insert = () =>
      tx((trx) =>
        store.insertTask(trx, { repoId, goal: "g", triggerSource: "user", backend: "claude" }),
      );
    const first = await insert();
    const second = await insert();
    const ended = await insert();
    await tx((trx) => store.cancelTaskIfActive(trx, ended.id, "user_cancelled"));
    await parkCodingTaskAt(tx, store, second.id, "awaiting_approval");
    const bound = new Date(Date.now() + 60_000);

    const listed = await tx((trx) => store.listTasksForCutover(trx, bound));

    expect(listed).toEqual([
      {
        id: first.id,
        status: "queued",
        triggerSource: "user",
        planApprovedAt: null,
        presubmitFixPasses: 0,
        claimedByRunId: null,
      },
      {
        id: second.id,
        status: "awaiting_approval",
        triggerSource: "user",
        planApprovedAt: null,
        presubmitFixPasses: 0,
        claimedByRunId: PLAN_RUN,
      },
    ]);
    expect(await tx((trx) => store.listTasksForCutover(trx, new Date(0)))).toEqual([]);
  });
});
