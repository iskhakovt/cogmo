import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Octokit } from "@octokit/rest";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SandboxClient } from "../../sandbox/index.js";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { codingRepoRow, codingTaskRow, identitySecrets } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import { cutoverAt } from "../../test/handovers.js";
import { GITHUB_REQUEST_TIMEOUT_MS } from "../coding/github-budgets.js";
import type { CodingStore, CutoverTask } from "../coding/store/index.js";
import { rearmCodingTasks } from "./rearm-coding-tasks.js";

const at = new Date("2026-12-08T12:00:00Z");

function task(id: string, overrides: Partial<CutoverTask>): CutoverTask {
  return {
    id,
    status: "queued",
    triggerSource: "user",
    planApprovedAt: null,
    presubmitFixPasses: 0,
    claimedByRunId: null,
    ...overrides,
  };
}

const APPROVED_AT = new Date("2026-12-08T11:00:00Z");

const ASKPASS_BASE = mkdtempSync(join(tmpdir(), "cogmo-rearm-askpass-"));

/** A task's askpass dir as a verify run leaves it, with the PAT in it; resolves to the dir. */
function askpassDir(taskId: string): string {
  const dir = join(ASKPASS_BASE, taskId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pat"), "github_pat_fixture");
  return dir;
}

function harness(tasks: CutoverTask[], sandboxKind: "configured" | "absent" = "configured") {
  const store = mock<CodingStore>();
  store.listTasksForCutover.mockResolvedValue(tasks);
  store.failTaskIfNonTerminal.mockResolvedValue({ kind: "failed" });
  store.approvePlanIfPending.mockResolvedValue({
    kind: "already_approved",
    approvedAt: APPROVED_AT,
  });
  const order: string[] = [];
  const sandbox = mock<Pick<SandboxClient, "deleteByTaskId">>();
  // Behind the fence, as the client runs every effect of a teardown.
  sandbox.deleteByTaskId.mockImplementation(async (taskId, fence) => {
    await fence?.check();
    order.push(`delete:${taskId}`);
  });
  const codingSandbox =
    sandboxKind === "configured"
      ? ({ kind: "configured", sandbox, askpassBaseDir: ASKPASS_BASE } as const)
      : ({ kind: "absent", askpassBaseDir: ASKPASS_BASE } as const);
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockResolvedValue([]);
  const dispatcher = mock<Pick<Dispatcher, "emit" | "startRun">>();
  dispatcher.emit.mockImplementation(async (events) => {
    order.push(...events.map((e) => `emit:${e.id}`));
    return ok(undefined);
  });
  dispatcher.startRun.mockResolvedValue(ok(undefined));
  store.setTaskSandboxDeletedAt.mockImplementation(async (_tx, taskId) => {
    order.push(`stamp:${taskId}`);
  });
  store.attachTaskPr.mockImplementation(async (_tx, taskId) => {
    order.push(`attach:${taskId}`);
    return { kind: "attached" };
  });
  store.failTaskIfNonTerminal.mockImplementation(async (_tx, taskId) => {
    order.push(`abandon:${taskId}`);
    return { kind: "failed" };
  });
  const check = vi.fn(async () => {});
  const list = vi.fn().mockResolvedValue({ data: [] });
  // A partial client: the PR lookup calls `pulls.list` alone.
  const octokit = { pulls: { list } } as unknown as Octokit;
  return {
    check,
    list,
    store,
    owedEvents,
    dispatcher,
    sandbox,
    order,
    run: () =>
      rearmCodingTasks(
        {
          runInTx: fakeRunInTx,
          store,
          owedEvents,
          fence: { check, runInTx: fakeRunInTx },
          secretsStore: identitySecrets(),
          octokitFactory: () => octokit,
          githubRequestTimeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
          dispatcher,
          codingSandbox,
        },
        cutoverAt(at, null),
      ),
  };
}

describe("rearmCodingTasks", () => {
  it("starts a queued task by its start event, under the admission's id", async () => {
    const h = harness([task("t-queued", {})]);

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.store.listTasksForCutover).toHaveBeenCalledWith(expect.anything(), at);
    expect(h.dispatcher.emit).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "coding/task/start",
        data: { taskId: "t-queued" },
        id: "task-start-t-queued",
      }),
    ]);
    expect(h.dispatcher.startRun).not.toHaveBeenCalled();
  });

  it("abandons a queued task when no coding sandbox is configured", async () => {
    const h = harness([task("t-queued", {})], "absent");

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.store.failTaskIfNonTerminal).toHaveBeenCalledWith(expect.anything(), "t-queued", {
      reason: "cutover_abandoned",
      detail: "",
    });
    expect(h.dispatcher.emit).not.toHaveBeenCalled();
  });

  it("abandons a planning task, owing its task-failed", async () => {
    const h = harness([task("t-planning", { status: "planning" })]);

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.store.failTaskIfNonTerminal).toHaveBeenCalledWith(expect.anything(), "t-planning", {
      reason: "cutover_abandoned",
      detail: "",
    });
    expect(h.owedEvents.record).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({
        name: "coding/task/failed",
        data: { taskId: "t-planning", reason: "cutover_abandoned" },
      }),
    ]);
    expect(h.dispatcher.emit).not.toHaveBeenCalled();
  });

  it("owes nothing for a planning task that ended meanwhile", async () => {
    const h = harness([task("t-planning", { status: "planning" })]);
    h.store.failTaskIfNonTerminal.mockResolvedValue({
      kind: "already_terminal",
      status: "cancelled",
    });

    await h.run();

    expect(h.owedEvents.record).not.toHaveBeenCalled();
  });

  it("starts only the progress follow for a user's unapproved plan", async () => {
    const h = harness([task("t-parked", { status: "awaiting_approval" })]);

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.dispatcher.startRun).toHaveBeenCalledWith(
      "coding-progress",
      expect.objectContaining({
        name: "coding/task/start",
        data: { taskId: "t-parked" },
        id: "task-start-t-parked",
      }),
    );
    expect(h.dispatcher.emit).not.toHaveBeenCalled();
  });

  it("sends an approved plan's plan-approved at the row's stamp", async () => {
    const h = harness([
      task("t-approved", { status: "awaiting_approval", planApprovedAt: APPROVED_AT }),
    ]);

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.dispatcher.emit).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "coding/task/plan-approved",
        data: { taskId: "t-approved", approvedAt: APPROVED_AT.toISOString() },
        id: "plan-approved-t-approved",
      }),
    ]);
    expect(h.dispatcher.startRun).not.toHaveBeenCalled();
  });

  it.each(["evolution", "skill_draft"] as const)(
    "clears a %s task's gate, then sends its plan-approved at the new stamp",
    async (triggerSource) => {
      const h = harness([task("t-evo", { status: "awaiting_approval", triggerSource })]);
      h.store.approvePlanIfPending.mockResolvedValue({ kind: "approved", conversationId: null });

      expect((await h.run())._unsafeUnwrap()).toBe(1);

      const stampedAt = expectDefined(
        h.store.approvePlanIfPending.mock.calls[0]?.[2],
        "the approval's stamp",
      );
      expect(h.dispatcher.emit).toHaveBeenCalledWith([
        expect.objectContaining({
          name: "coding/task/plan-approved",
          data: { taskId: "t-evo", approvedAt: stampedAt.toISOString() },
          id: "plan-approved-t-evo",
        }),
      ]);
    },
  );

  it("sends nothing for a plan no longer pending", async () => {
    const h = harness([
      task("t-approved", { status: "awaiting_approval", planApprovedAt: APPROVED_AT }),
    ]);
    h.store.approvePlanIfPending.mockResolvedValue({ kind: "not_pending", status: "cancelled" });

    expect((await h.run())._unsafeUnwrap()).toBe(0);

    expect(h.dispatcher.emit).not.toHaveBeenCalled();
  });

  it("abandons an executing task, owing its task-failed", async () => {
    const h = harness([task("t-exec", { status: "executing" })]);

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.store.failTaskIfNonTerminal).toHaveBeenCalledWith(expect.anything(), "t-exec", {
      reason: "cutover_abandoned",
      detail: "",
    });
    expect(h.dispatcher.emit).not.toHaveBeenCalled();
  });

  it("removes a pending fix's containers, then sends its presubmit-refused at the row's pass", async () => {
    const h = harness([task("t-fix", { status: "pending_fix", presubmitFixPasses: 2 })]);

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.order).toEqual(["delete:t-fix", "emit:presubmit-refused-t-fix-f2"]);
    expect(h.dispatcher.emit).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "coding/task/presubmit-refused",
        data: { taskId: "t-fix", fixPass: 2 },
      }),
    ]);
  });

  it("still sends a pending fix's trigger when the removal is unconfirmed", async () => {
    const h = harness([task("t-fix", { status: "pending_fix", presubmitFixPasses: 1 })]);
    h.sandbox.deleteByTaskId.mockRejectedValue(new Error("container not confirmed gone"));

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.dispatcher.emit).toHaveBeenCalledTimes(1);
  });

  it("abandons an approved plan and a pending fix when no coding sandbox is configured", async () => {
    const h = harness(
      [
        task("t-approved", { status: "awaiting_approval", planApprovedAt: APPROVED_AT }),
        task("t-fix", { status: "pending_fix", presubmitFixPasses: 1 }),
      ],
      "absent",
    );

    expect((await h.run())._unsafeUnwrap()).toBe(2);

    expect(h.store.failTaskIfNonTerminal).toHaveBeenCalledTimes(2);
    expect(h.store.approvePlanIfPending).not.toHaveBeenCalled();
    expect(h.dispatcher.emit).not.toHaveBeenCalled();
  });

  it("lands on the same ids when it runs again", async () => {
    const tasks = [
      task("t-approved", { status: "awaiting_approval", planApprovedAt: APPROVED_AT }),
      task("t-fix", { status: "pending_fix", presubmitFixPasses: 1 }),
    ];
    const h = harness(tasks);

    await h.run();
    await h.run();

    const ids = h.dispatcher.emit.mock.calls.flatMap(([events]) => events.map((e) => e.id));
    expect(ids).toEqual([
      "plan-approved-t-approved",
      "presubmit-refused-t-fix-f1",
      "plan-approved-t-approved",
      "presubmit-refused-t-fix-f1",
    ]);
  });

  it("removes a pending verify's containers, stamps them gone under its claimant, then sends its cli-done", async () => {
    const h = harness([
      task("t-verify", { status: "pending_verify", presubmitFixPasses: 1, claimedByRunId: "x@1" }),
    ]);

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.order).toEqual(["delete:t-verify", "stamp:t-verify", "emit:cli-done-t-verify-f1"]);
    expect(h.store.setTaskSandboxDeletedAt).toHaveBeenCalledWith(
      expect.anything(),
      "t-verify",
      "x@1",
      expect.any(String),
    );
    expect(h.dispatcher.emit).toHaveBeenCalledWith([
      expect.objectContaining({
        name: "coding/task/cli-done",
        data: { taskId: "t-verify", fixPass: 1 },
      }),
    ]);
  });

  it("sends a pending verify's trigger unstamped when the removal is unconfirmed or no run claimed it", async () => {
    const h = harness([
      task("t-1", { status: "pending_verify", claimedByRunId: "x@1" }),
      task("t-2", { status: "pending_verify" }),
    ]);
    h.sandbox.deleteByTaskId.mockRejectedValueOnce(new Error("container not confirmed gone"));

    expect((await h.run())._unsafeUnwrap()).toBe(2);

    expect(h.store.setTaskSandboxDeletedAt).not.toHaveBeenCalled();
    expect(h.dispatcher.emit).toHaveBeenCalledTimes(2);
  });

  it("abandons a verifying task, and a pending verify when no coding sandbox is configured", async () => {
    const h = harness(
      [
        task("t-verifying", { status: "verifying" }),
        task("t-verify", { status: "pending_verify" }),
      ],
      "absent",
    );
    const dir = askpassDir("t-verifying");

    expect((await h.run())._unsafeUnwrap()).toBe(2);

    expect(h.order).toEqual(["abandon:t-verifying", "abandon:t-verify"]);
    expect(h.dispatcher.emit).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(false);
  });

  it("removes a verifying task's containers and askpass dir, stamped under its claimant, then abandons it", async () => {
    const h = harness([task("t-verifying", { status: "verifying", claimedByRunId: "verify@run" })]);
    const dir = askpassDir("t-verifying");

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.order).toEqual(["delete:t-verifying", "stamp:t-verifying", "abandon:t-verifying"]);
    expect(h.store.setTaskSandboxDeletedAt).toHaveBeenCalledWith(
      expect.anything(),
      "t-verifying",
      "verify@run",
      expect.any(String),
    );
    expect(existsSync(dir)).toBe(false);
  });

  it("releases a verifying task's askpass dir and abandons it unstamped when the removal is unconfirmed", async () => {
    const h = harness([task("t-verifying", { status: "verifying", claimedByRunId: "verify@run" })]);
    h.sandbox.deleteByTaskId.mockRejectedValue(new Error("daemon unreachable"));
    const dir = askpassDir("t-verifying");

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.order).toEqual(["abandon:t-verifying"]);
    expect(existsSync(dir)).toBe(false);
  });

  it("attaches a pushed task's open PR, removes its containers and askpass dir, then abandons it", async () => {
    const h = harness([task("t-pushed", { status: "pushed" })]);
    const dir = askpassDir("t-pushed");
    const row = codingTaskRow({
      id: "t-pushed",
      status: "pushed",
      worktreeAssignment: { type: "host-path", branch: "cogmo/t", worktreePath: "/wt/t" },
    });
    h.store.getTask.mockResolvedValue(row);
    h.store.getRepoById.mockResolvedValue(
      codingRepoRow({ remoteUrl: "git@github.com:user/repo.git" }),
    );
    h.list.mockResolvedValue({
      data: [
        {
          number: 3,
          html_url: "https://github.com/user/repo/pull/3",
          created_at: "2026-12-08T11:30:00Z",
          head: { ref: "cogmo/t", sha: "e".repeat(40), repo: { full_name: "user/repo" } },
          base: { ref: "main", repo: { full_name: "user/repo" } },
        },
      ],
    });

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.order).toEqual(["attach:t-pushed", "delete:t-pushed", "abandon:t-pushed"]);
    expect(existsSync(dir)).toBe(false);
    expect(h.store.attachTaskPr).toHaveBeenCalledWith(expect.anything(), "t-pushed", {
      url: "https://github.com/user/repo/pull/3",
      number: 3,
      branchSha: "e".repeat(40),
      openedAt: "2026-12-08T11:30:00Z",
    });
  });

  it("still abandons a pushed task whose PR lookup fails", async () => {
    const h = harness([task("t-pushed", { status: "pushed" })]);
    h.store.getTask.mockResolvedValue(
      codingTaskRow({
        id: "t-pushed",
        status: "pushed",
        worktreeAssignment: { type: "host-path", branch: "cogmo/t", worktreePath: "/wt/t" },
      }),
    );
    h.store.getRepoById.mockResolvedValue(
      codingRepoRow({ remoteUrl: "git@github.com:user/repo.git" }),
    );
    h.list.mockRejectedValue(new Error("503"));

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.order).toEqual(["delete:t-pushed", "abandon:t-pushed"]);
  });

  it("leaves a pr_open task alone", async () => {
    const h = harness([task("t-pr", { status: "pr_open" })]);

    expect((await h.run())._unsafeUnwrap()).toBe(0);

    expect(h.order).toEqual([]);
  });

  it("stops at a refused dispatch", async () => {
    const h = harness([task("t-1", {}), task("t-2", {})]);
    h.dispatcher.emit.mockResolvedValueOnce(err({ kind: "unknown_function", functionId: "x" }));

    expect((await h.run())._unsafeUnwrapErr()).toEqual({
      kind: "unknown_function",
      functionId: "x",
    });
    expect(h.dispatcher.emit).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["pending_fix", "configured"],
    ["pending_verify", "configured"],
    ["verifying", "configured"],
    ["pushed", "configured"],
    ["queued", "absent"],
  ] as const)(
    "removes nothing of a %s task, sandbox %s, once the handover has moved",
    async (status, sandboxKind) => {
      const h = harness([task(`t-${status}`, { status })], sandboxKind);
      const dir = askpassDir(`t-${status}`);
      h.store.getTask.mockResolvedValue(codingTaskRow({ id: `t-${status}`, status }));
      h.store.getRepoById.mockResolvedValue(codingRepoRow());
      const moved = new Error("moved");
      h.check.mockRejectedValue(moved);

      await expect(h.run()).rejects.toBe(moved);

      expect(h.order).not.toContain(`delete:t-${status}`);
      expect(existsSync(dir)).toBe(true);
      expect(h.store.failTaskIfNonTerminal).not.toHaveBeenCalled();
    },
  );

  it("keeps the askpass dir when the handover moves while the containers go", async () => {
    const h = harness([task("t-late", { status: "pending_fix" })]);
    const dir = askpassDir("t-late");
    const moved = new Error("moved");
    h.check.mockResolvedValueOnce(undefined).mockRejectedValueOnce(moved);

    await expect(h.run()).rejects.toBe(moved);

    expect(existsSync(dir)).toBe(true);
    expect(h.dispatcher.emit).not.toHaveBeenCalled();
  });
});
