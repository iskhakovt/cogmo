import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SandboxClient } from "../../sandbox/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { codingRepoRow, codingTaskRow, fakeCodingSandbox } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { loadCodingSandboxEnv } from "./auth.js";
import { createTaskSandbox } from "./create-task-sandbox.js";
import type { CodingStore } from "./store/index.js";

const OWNER = { taskId: "task-1", token: "coding-task-start-x@run-1" };
const ASSIGNMENT = { type: "host-path", branch: "cogmo/task-1", worktreePath: "/wt/t" } as const;

function deps(load: typeof loadCodingSandboxEnv) {
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(codingTaskRow({ worktreeAssignment: ASSIGNMENT }));
  store.getRepoById.mockResolvedValue(codingRepoRow({ devcontainer: null }));
  store.setOwnedTaskFields.mockResolvedValue({ kind: "written" });
  store.failTaskIfOwned.mockResolvedValue({ kind: "failed" });
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockResolvedValue([]);
  const sandbox: Pick<SandboxClient, "capabilities" | "create"> = fakeCodingSandbox().sandbox;
  return {
    runInTx: fakeRunInTx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
    secretsStore: mock<SecretsStore>(),
    loadCodingSandboxEnv: load,
    sandbox,
    devbaseImage: "devbase",
    defaultResourceLimits: { cpus: 1, memory_bytes: 1, pids: 1 },
    taskTtlMs: 60_000,
  };
}

const TOKEN_PRESENT: typeof loadCodingSandboxEnv = async () => ok({ CLAUDE_CODE_OAUTH_TOKEN: "t" });

describe("createTaskSandbox", () => {
  it("creates the container and writes its row id under the run's token", async () => {
    const d = deps(TOKEN_PRESENT);

    const state = (await createTaskSandbox(d, OWNER))._unsafeUnwrap();

    expect(state).toMatchObject({ type: "local-docker", containerRowId: "row-1" });
    expect(d.sandbox.create).toHaveBeenCalledTimes(1);
    expect(d.store.setOwnedTaskFields).toHaveBeenCalledWith(
      expect.anything(),
      OWNER.taskId,
      OWNER.token,
      { containerId: "row-1" },
    );
  });

  it("records a missing token as credentials_unavailable, creating nothing", async () => {
    const d = deps(async () => err({ kind: "missing_oauth_token", message: "set the token" }));

    expect((await createTaskSandbox(d, OWNER))._unsafeUnwrapErr()).toEqual({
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

    expect((await createTaskSandbox(d, OWNER))._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
  });
});
