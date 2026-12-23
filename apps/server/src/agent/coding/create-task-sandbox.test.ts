import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { cleanupAskpass } from "../../sandbox/askpass.js";
import type { SandboxClient } from "../../sandbox/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  codingRepoRow,
  codingTaskRow,
  FIXTURE_IDENTITY,
  fakeCodingSandbox,
  identitySecrets,
} from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { loadCodingSandboxEnv } from "./auth.js";
import { createTaskSandbox } from "./create-task-sandbox.js";
import type { CodingStore } from "./store/index.js";

/** An attempt whose activity is live: its cancellation never fires. */
const LIVE = new AbortController().signal;

const OWNER = { taskId: "task-1", token: "coding-task-start-x@run-1" };
const PLAN = { ...OWNER, phase: "plan" } as const;
const EXECUTE = { ...OWNER, phase: "execute" } as const;
const PUBLISH = { ...OWNER, phase: "publish" } as const;
const ROOT = mkdtempSync(join(tmpdir(), "cogmo-create-"));
const ASKPASS_BASE = join(ROOT, "askpass");
const WORKTREE = join(ROOT, "wt");
const SCRATCH = `${WORKTREE}.verify`;
const ASSIGNMENT = { type: "host-path", branch: "cogmo/task-1", worktreePath: WORKTREE } as const;

function deps(load: typeof loadCodingSandboxEnv) {
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(codingTaskRow({ worktreeAssignment: ASSIGNMENT }));
  store.getRepoById.mockResolvedValue(codingRepoRow({ devcontainer: null }));
  store.setOwnedTaskFields.mockResolvedValue({ kind: "written" });
  store.setTaskResourceUsage.mockResolvedValue({ kind: "written" });
  store.failTaskIfOwned.mockResolvedValue({ kind: "failed" });
  store.getTaskClaim.mockResolvedValue({ status: "executing", claimedByRunId: OWNER.token });
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockResolvedValue([]);
  const sandbox: Pick<SandboxClient, "create" | "deleteByTaskId"> = fakeCodingSandbox().sandbox;
  return {
    runInTx: fakeRunInTx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
    secretsStore: identitySecrets(),
    loadCodingSandboxEnv: load,
    sandbox,
    devbaseImage: "devbase",
    askpassBaseDir: ASKPASS_BASE,
    defaultResourceLimits: { cpus: 1, memory_bytes: 1, pids: 1 },
    taskTtlMs: 60_000,
  };
}

function createdSpec(d: { sandbox: Pick<SandboxClient, "create"> }) {
  return expectDefined(vi.mocked(d.sandbox.create).mock.calls[0], "the create")[0];
}

const TOKEN_PRESENT: typeof loadCodingSandboxEnv = async () => ok({ CLAUDE_CODE_OAUTH_TOKEN: "t" });

describe("createTaskSandbox", () => {
  beforeEach(() => {
    cleanupAskpass({ baseDir: ASKPASS_BASE, rootTaskId: OWNER.taskId });
    rmSync(SCRATCH, { recursive: true, force: true });
  });
  afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

  it("creates the container and writes its row id under the run's token", async () => {
    const d = deps(TOKEN_PRESENT);

    const state = (await createTaskSandbox(d, PLAN, LIVE))._unsafeUnwrap();

    expect(state).toMatchObject({ containerRowId: "row-1" });
    expect(d.sandbox.create).toHaveBeenCalledTimes(1);
    expect(d.store.setOwnedTaskFields).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      { containerId: "row-1" },
    );
    expect(d.store.setTaskResourceUsage).not.toHaveBeenCalled();
  });

  it("removes the task's containers before it creates one", async () => {
    const d = deps(TOKEN_PRESENT);
    const order: string[] = [];
    vi.mocked(d.sandbox.deleteByTaskId).mockImplementation(async () => {
      order.push("delete");
    });
    vi.mocked(d.sandbox.create).mockImplementation(async (spec) => {
      order.push("create");
      return fakeCodingSandbox().sandbox.create(spec);
    });

    expectOk(await createTaskSandbox(d, EXECUTE, LIVE));

    expect(d.sandbox.deleteByTaskId).toHaveBeenCalledWith(OWNER.taskId);
    expect(order).toEqual(["delete", "create"]);
  });

  it("removes and creates nothing for a run that no longer owns the task", async () => {
    const d = deps(TOKEN_PRESENT);
    d.store.getTaskClaim.mockResolvedValue({ status: "verifying", claimedByRunId: "verify@run-2" });

    expect((await createTaskSandbox(d, EXECUTE, LIVE))._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "moved",
      status: "verifying",
    });
    expect(d.sandbox.deleteByTaskId).not.toHaveBeenCalled();
    expect(d.sandbox.create).not.toHaveBeenCalled();
  });

  it("fails sandbox_not_released, creating nothing, when the removal is unconfirmed", async () => {
    const d = deps(TOKEN_PRESENT);
    vi.mocked(d.sandbox.deleteByTaskId).mockRejectedValue(
      new Error("container not confirmed gone"),
    );

    expect((await createTaskSandbox(d, EXECUTE, LIVE))._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "sandbox_not_released",
    });
    expect(d.sandbox.create).not.toHaveBeenCalled();
    expect(d.store.failTaskIfOwned).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      {
        reason: "sandbox_not_released",
        detail: "the task's previous container could not be removed",
      },
    );
  });

  it("writes the execute phase's sandbox usage block under the run's token", async () => {
    const d = deps(TOKEN_PRESENT);

    expectOk(await createTaskSandbox(d, EXECUTE, LIVE));

    expect(d.store.setTaskResourceUsage).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      {
        sandbox: {
          backend: "local-docker",
          created_at: expect.any(String),
          provisioned: { cpu: 1, memory_bytes: 1 },
        },
      },
    );
  });

  it("returns the run's exit when the usage write finds the task gone from the run", async () => {
    const d = deps(TOKEN_PRESENT);
    d.store.setTaskResourceUsage.mockResolvedValue({
      kind: "left",
      via: "moved",
      status: "planning",
    });

    expect((await createTaskSandbox(d, EXECUTE, LIVE))._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "moved",
      status: "planning",
    });
  });

  it("records a missing token as credentials_unavailable, creating nothing", async () => {
    const d = deps(async () => err({ kind: "missing_oauth_token", message: "set the token" }));

    expect((await createTaskSandbox(d, PLAN, LIVE))._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "credentials_unavailable",
    });
    expect(d.sandbox.create).not.toHaveBeenCalled();
    expect(d.store.failTaskIfOwned).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      { reason: "credentials_unavailable", detail: "set the token" },
    );
  });

  it("returns the run's exit when the task left the run under the create", async () => {
    const d = deps(TOKEN_PRESENT);
    d.store.setOwnedTaskFields.mockResolvedValue({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });

    expect((await createTaskSandbox(d, PLAN, LIVE))._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
  });

  it("mounts the task's askpass dir for publish, writing no container id or usage", async () => {
    const d = deps(TOKEN_PRESENT);

    expectOk(await createTaskSandbox(d, PUBLISH, LIVE));

    expect(d.sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        askpass: expect.objectContaining({ hostDir: join(ASKPASS_BASE, OWNER.taskId) }),
      }),
    );
    expect(d.store.setOwnedTaskFields).not.toHaveBeenCalled();
    expect(d.store.setTaskResourceUsage).not.toHaveBeenCalled();
  });

  it("writes publish's askpass dir after the removal that wipes it, so the create mounts it", async () => {
    const d = deps(TOKEN_PRESENT);
    const pat = join(ASKPASS_BASE, OWNER.taskId, "pat");
    // As the supervisor's: the task's askpass dir goes with its containers.
    vi.mocked(d.sandbox.deleteByTaskId).mockImplementation(async (taskId) => {
      cleanupAskpass({ baseDir: ASKPASS_BASE, rootTaskId: taskId });
    });
    let mounted: string | null = null;
    vi.mocked(d.sandbox.create).mockImplementation(async (spec) => {
      mounted = existsSync(pat) ? readFileSync(pat, "utf8") : null;
      return fakeCodingSandbox().sandbox.create(spec);
    });

    expectOk(await createTaskSandbox(d, PUBLISH, LIVE));

    expect(mounted).toBe(FIXTURE_IDENTITY.pat);
  });

  it("fails publish's create credentials_unavailable on a missing GitHub identity, creating nothing", async () => {
    const d = { ...deps(TOKEN_PRESENT), secretsStore: mock<SecretsStore>() };
    d.store.getTaskClaim.mockResolvedValue({ status: "verifying", claimedByRunId: OWNER.token });

    expect((await createTaskSandbox(d, PUBLISH, LIVE))._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "credentials_unavailable",
    });
    expect(d.store.failTaskIfOwned).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      expect.objectContaining({ reason: "credentials_unavailable" }),
    );
    expect(d.sandbox.create).not.toHaveBeenCalled();
  });

  it("writes no askpass dir and creates nothing when the task fails while its identity loads", async () => {
    const d = deps(TOKEN_PRESENT);
    d.store.getTaskClaim.mockResolvedValue({ status: "verifying", claimedByRunId: OWNER.token });
    const loaded = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    const load = d.secretsStore.getSecret.getMockImplementation();
    d.secretsStore.getSecret.mockImplementation(async (tx, name) => {
      loading.resolve();
      await loaded.promise;
      return load?.(tx, name);
    });

    const attempt = createTaskSandbox(d, PUBLISH, LIVE);
    await loading.promise;
    // The attempt outlived its timeout, and the run's exit failed the task.
    d.store.getTaskClaim.mockResolvedValue({ status: "failed", claimedByRunId: OWNER.token });
    loaded.resolve();

    expect((await attempt)._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "ended",
      status: "failed",
    });
    expect(existsSync(join(ASKPASS_BASE, OWNER.taskId))).toBe(false);
    expect(d.sandbox.create).not.toHaveBeenCalled();
  });

  it("removes the askpass dir it wrote when the task fails before the create", async () => {
    const d = deps(TOKEN_PRESENT);
    d.store.getTaskClaim
      .mockResolvedValueOnce({ status: "verifying", claimedByRunId: OWNER.token })
      .mockResolvedValueOnce({ status: "verifying", claimedByRunId: OWNER.token })
      .mockResolvedValue({ status: "failed", claimedByRunId: OWNER.token });

    expect((await createTaskSandbox(d, PUBLISH, LIVE))._unsafeUnwrapErr()).toMatchObject({
      kind: "left",
      via: "ended",
    });
    expect(existsSync(join(ASKPASS_BASE, OWNER.taskId))).toBe(false);
    expect(d.sandbox.create).not.toHaveBeenCalled();
  });

  it("removes the askpass dir when the task fails under the create, leaving the container to the reaper", async () => {
    const d = deps(TOKEN_PRESENT);
    d.store.getTaskClaim.mockResolvedValue({ status: "verifying", claimedByRunId: OWNER.token });
    vi.mocked(d.sandbox.create).mockImplementation(async (spec) => {
      d.store.getTaskClaim.mockResolvedValue({ status: "failed", claimedByRunId: OWNER.token });
      return fakeCodingSandbox().sandbox.create(spec);
    });

    expect((await createTaskSandbox(d, PUBLISH, LIVE))._unsafeUnwrapErr()).toMatchObject({
      kind: "left",
      via: "ended",
    });
    expect(existsSync(join(ASKPASS_BASE, OWNER.taskId))).toBe(false);
    expect(d.sandbox.deleteByTaskId).toHaveBeenCalledTimes(1);
  });

  it("an attempt past its timeout writes no askpass dir and creates nothing", async () => {
    const d = deps(TOKEN_PRESENT);
    d.store.getTaskClaim.mockResolvedValue({ status: "verifying", claimedByRunId: OWNER.token });
    const timedOut = new AbortController();
    vi.mocked(d.sandbox.deleteByTaskId).mockImplementation(async () => timedOut.abort());

    await expect(createTaskSandbox(d, PUBLISH, timedOut.signal)).rejects.toThrow();
    expect(existsSync(join(ASKPASS_BASE, OWNER.taskId))).toBe(false);
    expect(d.sandbox.create).not.toHaveBeenCalled();
  });

  it("creates nothing when the task fails while the Claude token loads", async () => {
    const loaded = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    const d = deps(async (tx, secrets) => {
      loading.resolve();
      await loaded.promise;
      return TOKEN_PRESENT(tx, secrets);
    });

    const attempt = createTaskSandbox(d, EXECUTE, LIVE);
    await loading.promise;
    // The attempt outlived its timeout, and the run's exit failed the task.
    d.store.getTaskClaim.mockResolvedValue({ status: "failed", claimedByRunId: OWNER.token });
    loaded.resolve();

    expect((await attempt)._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "ended",
      status: "failed",
    });
    expect(d.sandbox.create).not.toHaveBeenCalled();
  });

  it("removes the askpass dir it wrote when cancelled under the create", async () => {
    const cancelled = new AbortController();
    const dir = join(ASKPASS_BASE, OWNER.taskId);
    const d = deps(TOKEN_PRESENT);
    d.store.getTaskClaim.mockResolvedValue({ status: "verifying", claimedByRunId: OWNER.token });
    let written = false;
    vi.mocked(d.sandbox.create).mockImplementation(async (spec) => {
      written = existsSync(dir);
      cancelled.abort();
      return fakeCodingSandbox().sandbox.create(spec);
    });

    await expect(createTaskSandbox(d, PUBLISH, cancelled.signal)).rejects.toThrow();
    expect(written).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it("a cancelled attempt removes nothing", async () => {
    const d = deps(TOKEN_PRESENT);
    const cancelled = new AbortController();
    cancelled.abort();

    await expect(createTaskSandbox(d, EXECUTE, cancelled.signal)).rejects.toThrow();
    expect(d.sandbox.deleteByTaskId).not.toHaveBeenCalled();
    expect(d.sandbox.create).not.toHaveBeenCalled();
  });

  it("mounts no askpass dir for plan or execute", async () => {
    const d = deps(TOKEN_PRESENT);

    expectOk(await createTaskSandbox(d, EXECUTE, LIVE));

    expect(vi.mocked(d.sandbox.create).mock.calls[0]?.[0]).not.toHaveProperty("askpass");
  });

  it("creates the scratch directory anew for the stage session", async () => {
    const d = deps(TOKEN_PRESENT);
    mkdirSync(join(SCRATCH, "tree"), { recursive: true });
    writeFileSync(join(SCRATCH, "tree", "stale.ts"), "");

    expectOk(await createTaskSandbox(d, { ...OWNER, phase: "stage" }, LIVE));

    expect(readdirSync(SCRATCH).sort()).toEqual(["cache", "tree"]);
    expect(readdirSync(join(SCRATCH, "tree"))).toEqual([]);
    expect(createdSpec(d)).toMatchObject({ worktree: { hostPath: WORKTREE } });
  });

  it("creates the suite session over what the stage left", async () => {
    const d = deps(TOKEN_PRESENT);
    mkdirSync(join(SCRATCH, "tree"), { recursive: true });
    writeFileSync(join(SCRATCH, "tree", "staged.ts"), "");

    expectOk(await createTaskSandbox(d, { ...OWNER, phase: "suite" }, LIVE));

    expect(readdirSync(join(SCRATCH, "tree"))).toEqual(["staged.ts"]);
    expect(createdSpec(d)).toMatchObject({ worktree: { hostPath: join(SCRATCH, "tree") } });
  });

  it("removes the scratch directory before the publish session", async () => {
    const d = deps(TOKEN_PRESENT);
    mkdirSync(join(SCRATCH, "tree"), { recursive: true });

    expectOk(await createTaskSandbox(d, PUBLISH, LIVE));

    expect(existsSync(SCRATCH)).toBe(false);
    expect(createdSpec(d)).toMatchObject({ worktree: { hostPath: WORKTREE, readOnly: true } });
  });

  it.each(["stage", "suite", "publish"] as const)(
    "loads no Claude token for the %s session, and writes no row",
    async (phase) => {
      const load = vi.fn(TOKEN_PRESENT);
      const d = deps(load);

      expectOk(await createTaskSandbox(d, { ...OWNER, phase }, LIVE));

      expect(load).not.toHaveBeenCalled();
      expect(createdSpec(d).env ?? {}).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      expect(d.store.setOwnedTaskFields).not.toHaveBeenCalled();
      expect(d.store.setTaskResourceUsage).not.toHaveBeenCalled();
    },
  );

  it.each(["stage", "publish"] as const)(
    "leaves the scratch directory of a task that ended under the %s create",
    async (phase) => {
      const d = deps(TOKEN_PRESENT);
      mkdirSync(join(SCRATCH, "tree"), { recursive: true });
      writeFileSync(join(SCRATCH, "tree", "kept.ts"), "");
      d.store.getTaskClaim
        .mockResolvedValueOnce({ status: "verifying", claimedByRunId: OWNER.token })
        .mockResolvedValue({ status: "failed", claimedByRunId: OWNER.token });

      expect(
        (await createTaskSandbox(d, { ...OWNER, phase }, LIVE))._unsafeUnwrapErr(),
      ).toMatchObject({ kind: "left", via: "ended" });
      expect(readdirSync(join(SCRATCH, "tree"))).toEqual(["kept.ts"]);
      expect(d.sandbox.create).not.toHaveBeenCalled();
    },
  );

  it("creates no single verify container, failing the task", async () => {
    const d = deps(TOKEN_PRESENT);

    expect(
      (await createTaskSandbox(d, { ...OWNER, phase: "verify" }, LIVE))._unsafeUnwrapErr(),
    ).toEqual({ kind: "recorded", reason: "sandbox_not_released" });
    expect(d.sandbox.create).not.toHaveBeenCalled();
    expect(existsSync(join(ASKPASS_BASE, OWNER.taskId))).toBe(false);
  });
});
