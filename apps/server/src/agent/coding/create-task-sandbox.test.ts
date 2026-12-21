import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { cleanupAskpass } from "../../sandbox/askpass.js";
import type { SandboxClient } from "../../sandbox/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { expectOk } from "../../test/assertions.js";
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

const OWNER = { taskId: "task-1", token: "coding-task-start-x@run-1" };
const PLAN = { ...OWNER, phase: "plan" } as const;
const EXECUTE = { ...OWNER, phase: "execute" } as const;
const VERIFY = { ...OWNER, phase: "verify" } as const;
const ASSIGNMENT = { type: "host-path", branch: "cogmo/task-1", worktreePath: "/wt/t" } as const;
const ASKPASS_BASE = mkdtempSync(join(tmpdir(), "cogmo-create-askpass-"));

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
  const sandbox: Pick<SandboxClient, "backendId" | "capabilities" | "create" | "deleteByTaskId"> =
    fakeCodingSandbox().sandbox;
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

const TOKEN_PRESENT: typeof loadCodingSandboxEnv = async () => ok({ CLAUDE_CODE_OAUTH_TOKEN: "t" });

describe("createTaskSandbox", () => {
  it("creates the container and writes its row id under the run's token", async () => {
    const d = deps(TOKEN_PRESENT);

    const state = (await createTaskSandbox(d, PLAN))._unsafeUnwrap();

    expect(state).toMatchObject({ type: "local-docker", containerRowId: "row-1" });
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

    expectOk(await createTaskSandbox(d, EXECUTE));

    expect(d.sandbox.deleteByTaskId).toHaveBeenCalledWith(OWNER.taskId);
    expect(order).toEqual(["delete", "create"]);
  });

  it("removes and creates nothing for a run that no longer owns the task", async () => {
    const d = deps(TOKEN_PRESENT);
    d.store.getTaskClaim.mockResolvedValue({ status: "verifying", claimedByRunId: "verify@run-2" });

    expect((await createTaskSandbox(d, EXECUTE))._unsafeUnwrapErr()).toEqual({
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

    expect((await createTaskSandbox(d, EXECUTE))._unsafeUnwrapErr()).toEqual({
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

    expectOk(await createTaskSandbox(d, EXECUTE));

    expect(d.store.setTaskResourceUsage).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      {
        sandbox: {
          backend: "fake",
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

    expect((await createTaskSandbox(d, EXECUTE))._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "moved",
      status: "planning",
    });
  });

  it("records a missing token as credentials_unavailable, creating nothing", async () => {
    const d = deps(async () => err({ kind: "missing_oauth_token", message: "set the token" }));

    expect((await createTaskSandbox(d, PLAN))._unsafeUnwrapErr()).toEqual({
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

    expect((await createTaskSandbox(d, PLAN))._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
  });

  it("mounts the task's askpass dir for verify, writing no container id or usage", async () => {
    const d = deps(TOKEN_PRESENT);

    expectOk(await createTaskSandbox(d, VERIFY));

    expect(d.sandbox.create).toHaveBeenCalledWith(
      expect.objectContaining({
        askpass: expect.objectContaining({ hostDir: join(ASKPASS_BASE, OWNER.taskId) }),
      }),
    );
    expect(d.store.setOwnedTaskFields).not.toHaveBeenCalled();
    expect(d.store.setTaskResourceUsage).not.toHaveBeenCalled();
  });

  it("writes verify's askpass dir after the removal that wipes it, so the create mounts it", async () => {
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

    expectOk(await createTaskSandbox(d, VERIFY));

    expect(mounted).toBe(FIXTURE_IDENTITY.pat);
  });

  it("fails verify's create credentials_unavailable on a missing GitHub identity, creating nothing", async () => {
    const d = { ...deps(TOKEN_PRESENT), secretsStore: mock<SecretsStore>() };
    d.store.getTaskClaim.mockResolvedValue({ status: "verifying", claimedByRunId: OWNER.token });

    expect((await createTaskSandbox(d, VERIFY))._unsafeUnwrapErr()).toEqual({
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

  it("mounts no askpass dir for plan or execute", async () => {
    const d = deps(TOKEN_PRESENT);

    expectOk(await createTaskSandbox(d, EXECUTE));

    expect(vi.mocked(d.sandbox.create).mock.calls[0]?.[0]).not.toHaveProperty("askpass");
  });
});
