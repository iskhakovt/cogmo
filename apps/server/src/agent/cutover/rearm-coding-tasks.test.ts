import { err, ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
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

function harness(tasks: CutoverTask[], codingSandbox: "configured" | "absent" = "configured") {
  const store = mock<Pick<CodingStore, "listTasksForCutover" | "failTaskIfNonTerminal">>();
  store.listTasksForCutover.mockResolvedValue(tasks);
  store.failTaskIfNonTerminal.mockResolvedValue({ kind: "failed" });
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockResolvedValue([]);
  const dispatcher = mock<Pick<Dispatcher, "emit" | "startRun">>();
  dispatcher.emit.mockResolvedValue(ok(undefined));
  dispatcher.startRun.mockResolvedValue(ok(undefined));
  return {
    store,
    owedEvents,
    dispatcher,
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

  it("leaves an approved plan, an automated task's plan and the later statuses alone", async () => {
    const h = harness([
      task("t-approved", { status: "awaiting_approval", planApprovedAt: new Date() }),
      task("t-evo", { status: "awaiting_approval", triggerSource: "evolution" }),
      task("t-exec", { status: "executing" }),
      task("t-verify", { status: "pending_verify" }),
    ]);

    expect((await h.run())._unsafeUnwrap()).toBe(0);

    expect(h.dispatcher.emit).not.toHaveBeenCalled();
    expect(h.dispatcher.startRun).not.toHaveBeenCalled();
    expect(h.store.failTaskIfNonTerminal).not.toHaveBeenCalled();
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
