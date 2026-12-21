import type { WorkflowClient, WorkflowHandle } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx, manualTimer, turnFixture } from "../../test/factories.js";
import type { ResumePausedTurnArgs } from "../handle-message/turn-activities.js";
import type { TurnStore } from "../store/turns.js";
import { createResumePausedTurnActivities, resumePausedTurn } from "./resume-paused-turn.js";
import {
  type DeadlineTimer,
  PHASE_RETRIES,
  type TurnControlPort,
  type TurnControlSent,
  temporalTurnControl,
} from "./send-turn-control.js";

/** The activity's clock. */
const NOW = new Date("2026-12-21T12:00:00.000Z");

/** A timer at `NOW` whose deadline never fires within a test. */
const IDLE: DeadlineTimer = { now: () => NOW.getTime(), sleep: () => new Promise(() => undefined) };

const ARGS: ResumePausedTurnArgs = {
  requestId: "turn-resume-turn-1-2",
  conversationId: "conv-1",
  turnId: "turn-1",
  generation: 2,
};

function deps(...sent: ReadonlyArray<TurnControlSent>) {
  const turnStore = mock<Pick<TurnStore, "getTurn">>();
  turnStore.getTurn.mockResolvedValue(
    turnFixture("paused", { executionKey: "handle-message:turn-wake-1" }),
  );
  const turnControl = mock<TurnControlPort>();
  for (const each of sent) {
    turnControl.send.mockResolvedValueOnce(ok(each));
  }
  const phaseRetry = { ...PHASE_RETRIES, wait: vi.fn(async () => undefined) };
  return { runInTx: fakeRunInTx, turnStore, turnControl, phaseRetry, timer: IDLE };
}

describe("resumePausedTurn", () => {
  it("sends resume_now for the generation to the turn's execution key, under the request id", async () => {
    const d = deps({ kind: "answered", answer: { kind: "resumed" } });

    expect(await resumePausedTurn(d, ARGS)).toEqual(ok({ kind: "resumed" }));
    expect(d.turnStore.getTurn).toHaveBeenCalledWith(expect.anything(), "turn-1");
    expect(d.turnControl.send).toHaveBeenCalledExactlyOnceWith({
      executionKey: "handle-message:turn-wake-1",
      updateId: "turn-resume-turn-1-2",
      request: { action: "resume_now", generation: 2 },
      deadline: new Date(NOW.getTime() + 20_000),
    });
  });

  it("sets the deadline at the attempt's start, before the turn's read", async () => {
    let at = NOW.getTime();
    const d = {
      ...deps({ kind: "answered", answer: { kind: "resumed" } }),
      timer: { ...IDLE, now: () => at },
    };
    d.turnStore.getTurn.mockImplementation(async () => {
      at += 5_000;
      return turnFixture("paused", { executionKey: "handle-message:turn-wake-1" });
    });

    await resumePausedTurn(d, ARGS);
    expect(d.turnControl.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deadline: new Date(NOW.getTime() + 20_000) }),
    );
  });

  it.each<[TurnControlSent, unknown]>([
    [
      { kind: "answered", answer: { kind: "superseded", by: "abandon" } },
      { kind: "superseded", by: "abandon" },
    ],
    [
      { kind: "rejected", reason: "stale_generation" },
      { kind: "rejected", reason: "stale_generation" },
    ],
    [
      { kind: "rejected", reason: "not_paused" },
      { kind: "rejected", reason: "not_paused" },
    ],
    [
      { kind: "rejected", reason: "pending" },
      { kind: "rejected", reason: "pending" },
    ],
    [{ kind: "not_running" }, { kind: "not_running" }],
  ])("maps %j to %j", async (sent, verdict) => {
    expect(await resumePausedTurn(deps(sent), ARGS)).toEqual(ok(verdict));
  });

  it("resends a phase rejection under the same update id before its verdict", async () => {
    const d = deps(
      { kind: "rejected", reason: "phase" },
      { kind: "answered", answer: { kind: "resumed" } },
    );

    expect(await resumePausedTurn(d, ARGS)).toEqual(ok({ kind: "resumed" }));
    expect(d.turnControl.send.mock.calls.map(([sent]) => sent.updateId)).toEqual([
      "turn-resume-turn-1-2",
      "turn-resume-turn-1-2",
    ]);
  });

  it("returns a phase rejection past its retries", async () => {
    const phase: TurnControlSent = { kind: "rejected", reason: "phase" };
    const d = deps(phase, phase, phase, phase);

    expect(await resumePausedTurn(d, ARGS)).toEqual(ok({ kind: "rejected", reason: "phase" }));
    expect(d.turnControl.send).toHaveBeenCalledTimes(4);
  });

  it("returns not_running for a turn with no row, and sends nothing", async () => {
    const d = deps({ kind: "answered", answer: { kind: "resumed" } });
    d.turnStore.getTurn.mockResolvedValue(undefined);

    expect(await resumePausedTurn(d, ARGS)).toEqual(ok({ kind: "not_running" }));
    expect(d.turnControl.send).not.toHaveBeenCalled();
  });

  it("throws on a resume answered abandoned", async () => {
    const d = deps({ kind: "answered", answer: { kind: "abandoned" } });

    await expect(resumePausedTurn(d, ARGS)).rejects.toThrow(/answered a resume abandoned/);
  });

  it("returns unreachable at the deadline when the turn's read never settles, and sends nothing", async () => {
    const d = deps({ kind: "answered", answer: { kind: "resumed" } });
    d.turnStore.getTurn.mockReturnValue(new Promise(() => undefined));
    const { timer, sleep, expire } = manualTimer(NOW.getTime());

    const resumed = resumePausedTurn({ ...d, timer }, ARGS);
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledWith(20_000, expect.any(AbortSignal)));
    expire();
    expect(await resumed).toEqual(err({ kind: "unreachable" }));
    expect(d.turnControl.send).not.toHaveBeenCalled();
  });

  it("starts no update when the turn's read settles after the deadline", async () => {
    const d = deps();
    const read = Promise.withResolvers<ReturnType<typeof turnFixture>>();
    d.turnStore.getTurn.mockReturnValue(read.promise);
    const { timer, sleep, advance, expire } = manualTimer(NOW.getTime());
    const handle = mock<WorkflowHandle>();
    const workflow = mock<Pick<WorkflowClient, "getHandle" | "withDeadline">>();
    workflow.getHandle.mockReturnValue(handle);
    workflow.withDeadline.mockImplementation((_deadline, fn) => fn());

    const resumed = resumePausedTurn(
      { ...d, timer, turnControl: temporalTurnControl(workflow, timer) },
      ARGS,
    );
    await vi.waitFor(() => expect(sleep).toHaveBeenCalled());
    advance(20_000);
    expire();
    expect(await resumed).toEqual(err({ kind: "unreachable" }));
    read.resolve(turnFixture("paused", { executionKey: "handle-message:turn-wake-1" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(handle.executeUpdate).not.toHaveBeenCalled();
  });

  it("returns unreachable when the send gets no answer", async () => {
    const d = deps();
    d.turnControl.send.mockResolvedValue(err({ kind: "unreachable" }));

    expect(await resumePausedTurn(d, ARGS)).toEqual(err({ kind: "unreachable" }));
  });
});

describe("createResumePausedTurnActivities", () => {
  it("returns the verdict as the activity's outcome", async () => {
    const { resumePausedTurn: activity } = createResumePausedTurnActivities(
      deps({ kind: "answered", answer: { kind: "resumed" } }),
    );

    expect(await activity(ARGS)).toEqual({ ok: true, value: { kind: "resumed" } });
  });

  it("fails the attempt retryable with unreachable", async () => {
    const d = deps();
    d.turnControl.send.mockResolvedValue(err({ kind: "unreachable" }));
    const { resumePausedTurn: activity } = createResumePausedTurnActivities(d);

    const failure = await activity(ARGS).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect(failure).toMatchObject({
      type: "unreachable",
      nonRetryable: false,
      details: [{ kind: "unreachable" }],
    });
  });
});
