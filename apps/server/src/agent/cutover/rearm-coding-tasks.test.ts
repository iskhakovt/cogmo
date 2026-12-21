import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SandboxClient } from "../../sandbox/index.js";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { CodingStore, CutoverTask } from "../coding/store/index.js";
import { rearmCodingTasks } from "./rearm-coding-tasks.js";

const cutoverAt = new Date("2026-12-08T12:00:00Z");
const bounds = { stop: null, cutoverAt };

function task(id: string, overrides: Partial<CutoverTask>): CutoverTask {
  return {
    id,
    status: "queued",
    triggerSource: "user",
    planApprovedAt: null,
    presubmitFixPasses: 0,
    ...overrides,
  };
}

const APPROVED_AT = new Date("2026-12-08T11:00:00Z");

function harness(tasks: CutoverTask[], sandboxKind: "configured" | "absent" = "configured") {
  const store =
    mock<
      Pick<CodingStore, "listTasksForCutover" | "failTaskIfNonTerminal" | "approvePlanIfPending">
    >();
  store.listTasksForCutover.mockResolvedValue(tasks);
  store.failTaskIfNonTerminal.mockResolvedValue({ kind: "failed" });
  store.approvePlanIfPending.mockResolvedValue({
    kind: "already_approved",
    approvedAt: APPROVED_AT,
  });
  const order: string[] = [];
  const sandbox = mock<Pick<SandboxClient, "deleteByTaskId">>();
  sandbox.deleteByTaskId.mockImplementation(async (taskId) => {
    order.push(`delete:${taskId}`);
  });
  const codingSandbox =
    sandboxKind === "configured"
      ? ({ kind: "configured", sandbox, askpassBaseDir: "/nonexistent/askpass" } as const)
      : ({ kind: "absent" } as const);
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockResolvedValue([]);
  const dispatcher = mock<Pick<Dispatcher, "emit" | "startRun">>();
  dispatcher.emit.mockImplementation(async (events) => {
    order.push(...events.map((e) => `emit:${e.id}`));
    return ok(undefined);
  });
  dispatcher.startRun.mockResolvedValue(ok(undefined));
  return {
    store,
    owedEvents,
    dispatcher,
    sandbox,
    order,
    run: () =>
      rearmCodingTasks(
        { runInTx: fakeRunInTx, store, owedEvents, dispatcher, codingSandbox },
        bounds,
      ),
  };
}

describe("rearmCodingTasks", () => {
  it("starts a queued task by its start event, under the admission's id", async () => {
    const h = harness([task("t-queued", {})]);

    expect((await h.run())._unsafeUnwrap()).toBe(1);

    expect(h.store.listTasksForCutover).toHaveBeenCalledWith(expect.anything(), cutoverAt);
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

  it("clears an automated task's gate, then sends its plan-approved at the new stamp", async () => {
    const h = harness([task("t-evo", { status: "awaiting_approval", triggerSource: "evolution" })]);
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
  });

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

  it("leaves the verify statuses alone", async () => {
    const h = harness([
      task("t-verify", { status: "pending_verify" }),
      task("t-verifying", { status: "verifying" }),
    ]);

    expect((await h.run())._unsafeUnwrap()).toBe(0);

    expect(h.dispatcher.emit).not.toHaveBeenCalled();
    expect(h.dispatcher.startRun).not.toHaveBeenCalled();
    expect(h.store.failTaskIfNonTerminal).not.toHaveBeenCalled();
    expect(vi.mocked(h.sandbox.deleteByTaskId)).not.toHaveBeenCalled();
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
});
