import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { runGit } from "../../secrets/git-askpass.js";
import { SKILLS_CODING_REPO_NAME } from "../../skills/repo.js";
import type { SkillRunner } from "../../skills/runner.js";
import { expectDefined } from "../../test/assertions.js";
import { codingRepoRow, codingTaskRow } from "../../test/coding-fixtures.js";
import { fakeRunInTx, mockSecretsStore } from "../../test/factories.js";
import type { AnnounceTaskFailureDeps } from "./announce-task-failure.js";
import type { AutoRegisterSkillDeps } from "./auto-register-skill.js";
import { createCodingLeafActivities } from "./leaf-activities.js";
import type { CodingStore } from "./store/index.js";

const attempt = vi.hoisted(() => ({
  heartbeat: vi.fn<() => void>(),
  controller: new AbortController(),
}));

vi.mock("@temporalio/activity", () => ({
  Context: {
    current: () => ({
      heartbeat: attempt.heartbeat,
      cancellationSignal: attempt.controller.signal,
    }),
  },
}));

vi.mock("../../secrets/git-askpass.js", () => ({
  runGit: vi.fn(async () => ({ stdout: "", stderr: "" })),
  withGitAskpass: vi.fn(async (_pat: string, work: (env: unknown) => Promise<unknown>) => work({})),
}));

/** The activity over a skills-repo task, with a register that ends only when its signal aborts. */
function harness() {
  attempt.controller = new AbortController();
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(
    codingTaskRow({
      conversationId: null,
      worktreeAssignment: { type: "host-path", branch: "cogmo/abc", worktreePath: "/w" },
    }),
  );
  store.getRepoById.mockResolvedValue(codingRepoRow({ name: SKILLS_CODING_REPO_NAME }));
  const skillRunner = mock<SkillRunner>();
  skillRunner.register.mockImplementation(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        const stop = expectDefined(signal, "register's signal");
        stop.addEventListener("abort", () => reject(stop.reason));
      }),
  );
  const identity = { pat: "p", sshPrivateKey: "k", sshPublicKey: "k", login: "bot", id: "1" };
  const { autoRegisterSkill } = createCodingLeafActivities({
    autoRegister: mock<AutoRegisterSkillDeps>({
      runInTx: fakeRunInTx,
      store,
      secretsStore: mockSecretsStore({
        getSecret: vi.fn().mockResolvedValue(JSON.stringify(identity)),
      }),
      skillRunner,
      skillsRepoPath: "/skills",
    }),
    announce: mock<AnnounceTaskFailureDeps>(),
  });
  return { autoRegisterSkill, skillRunner };
}

describe("autoRegisterSkill", () => {
  it("heartbeats, and stops the register when the activity is cancelled", async () => {
    const { autoRegisterSkill, skillRunner } = harness();

    const registering = autoRegisterSkill({ taskId: "task-1" });
    await vi.waitFor(() => expect(skillRunner.register).toHaveBeenCalledTimes(1));
    expect(attempt.heartbeat).toHaveBeenCalled();

    const cancelled = new Error("cancelled");
    attempt.controller.abort(cancelled);
    await expect(registering).rejects.toBe(cancelled);
  });

  it("stops the register at its own deadline too", async () => {
    const { autoRegisterSkill, skillRunner } = harness();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    try {
      const registering = autoRegisterSkill({ taskId: "task-1" });
      await vi.waitFor(() => expect(skillRunner.register).toHaveBeenCalledTimes(1));

      const passed = new DOMException("the deadline passed", "TimeoutError");
      deadline.abort(passed);
      await expect(registering).rejects.toBe(passed);
    } finally {
      timeout.mockRestore();
    }
  });

  it("stops the fetch when the activity is cancelled, and registers nothing", async () => {
    const { autoRegisterSkill, skillRunner } = harness();
    vi.mocked(runGit).mockImplementationOnce(
      (_args, _env, opts) =>
        new Promise((_resolve, reject) => {
          const stop = expectDefined(opts?.signal, "the fetch's signal");
          stop.addEventListener("abort", () => reject(stop.reason));
        }),
    );

    const registering = autoRegisterSkill({ taskId: "task-1" });
    await vi.waitFor(() => expect(runGit).toHaveBeenCalledTimes(1));
    const cancelled = new Error("cancelled");
    attempt.controller.abort(cancelled);

    await expect(registering).rejects.toBe(cancelled);
    expect(skillRunner.register).not.toHaveBeenCalled();
  });
});
