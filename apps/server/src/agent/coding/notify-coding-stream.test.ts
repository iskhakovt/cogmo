import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { codingTaskRow } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import { notifyCodingStream } from "./notify-coding-stream.js";
import type { ExecuteStreamHandle, PlanStreamHandle } from "./progress-stream.js";
import type { CodingStore, CodingTaskRow } from "./store/index.js";
import { describeTaskFailure } from "./task-failure.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => log } }));

function notify(
  row: CodingTaskRow,
  fail = vi.fn<PlanStreamHandle["fail"]>().mockResolvedValue(undefined),
) {
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(row);
  const planStream = () => ({ appendText: vi.fn(), finalize: vi.fn(), fail });
  const execute = mock<ExecuteStreamHandle>();
  execute.complete.mockResolvedValue(undefined);
  execute.fail.mockResolvedValue(undefined);
  const deps = { runInTx: fakeRunInTx, store, planStream, executeStream: () => execute };
  return {
    fail,
    execute,
    run: (notice: "failed" | "ended") =>
      notifyCodingStream(deps, { taskId: row.id, phase: "plan", notice }),
    runExecute: (notice: "failed" | "ended") =>
      notifyCodingStream(deps, { taskId: row.id, phase: "execute", notice }),
    handOff: (tokens: { input: number; output: number } | null) =>
      notifyCodingStream(deps, { taskId: row.id, phase: "execute", notice: "handed_off", tokens }),
  };
}

describe("notifyCodingStream", () => {
  it("says the recorded failure the row holds", async () => {
    const n = notify(
      codingTaskRow({
        status: "failed",
        failureReason: "credentials_unavailable",
        failureDetail: "set the token",
      }),
    );

    await n.run("failed");

    expect(n.fail).toHaveBeenCalledWith(
      describeTaskFailure({ reason: "credentials_unavailable", detail: "set the token" }),
    );
  });

  it("says a Cancel ended the plan", async () => {
    const n = notify(codingTaskRow({ status: "cancelled", failureReason: "user_cancelled" }));

    await n.run("ended");

    expect(n.fail).toHaveBeenCalledWith("Task cancelled while planning.");
  });

  it("names the status of a task another writer ended", async () => {
    const n = notify(codingTaskRow({ status: "pr_open" }));

    await n.run("ended");

    expect(n.fail).toHaveBeenCalledWith("The task had already ended (pr_open).");
  });

  it("completes the execute stream on a hand-off, with the session's own token counts", async () => {
    // A fix pass's row holds every pass's tokens summed.
    const n = notify(
      codingTaskRow({
        status: "pending_verify",
        resourceUsage: { tokens_input: 500, tokens_output: 90, counted_fix_pass: 1 },
      }),
    );

    await n.handOff({ input: 120, output: 30 });

    expect(n.execute.complete).toHaveBeenCalledWith(true, { input: 120, output: 30 });
    expect(n.fail).not.toHaveBeenCalled();
  });

  it("completes the execute stream with no counts when the session reported none", async () => {
    const n = notify(
      codingTaskRow({ status: "pending_verify", resourceUsage: { tokens_input: 500 } }),
    );

    await n.handOff(null);

    expect(n.execute.complete).toHaveBeenCalledWith(true, undefined);
  });

  it("fails the execute stream with what the row says ended the run", async () => {
    const n = notify(codingTaskRow({ status: "cancelled", failureReason: "user_cancelled" }));

    await n.runExecute("ended");

    expect(n.execute.fail).toHaveBeenCalledWith("Task cancelled while executing.");
    expect(n.fail).not.toHaveBeenCalled();
  });

  it("logs a failed delivery rather than throwing", async () => {
    const n = notify(
      codingTaskRow({ status: "cancelled", failureReason: "user_cancelled" }),
      vi.fn<PlanStreamHandle["fail"]>().mockRejectedValue(new Error("telegram down")),
    );

    await expect(n.run("ended")).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: expect.any(String), notice: "ended" }),
      "coding stream notice failed",
    );
  });
});
