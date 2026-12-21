import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx, turnFixture } from "../../test/factories.js";
import type { ResumePausedTurnArgs } from "../handle-message/turn-activities.js";
import type { TurnStore } from "../store/turns.js";
import { resumePausedTurn } from "./resume-paused-turn.js";
import { PHASE_RETRIES, type TurnControlPort, type TurnControlSent } from "./send-turn-control.js";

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
    turnControl.send.mockResolvedValueOnce(each);
  }
  const phaseRetry = { ...PHASE_RETRIES, wait: vi.fn(async () => undefined) };
  return { runInTx: fakeRunInTx, turnStore, turnControl, phaseRetry };
}

describe("resumePausedTurn", () => {
  it("sends resume_now for the generation to the turn's execution key, under the request id", async () => {
    const d = deps({ kind: "answered", answer: { kind: "resumed" } });

    expect(await resumePausedTurn(d, ARGS)).toEqual({ kind: "resumed" });
    expect(d.turnStore.getTurn).toHaveBeenCalledWith(expect.anything(), "turn-1");
    expect(d.turnControl.send).toHaveBeenCalledExactlyOnceWith({
      executionKey: "handle-message:turn-wake-1",
      updateId: "turn-resume-turn-1-2",
      request: { action: "resume_now", generation: 2 },
    });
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
    expect(await resumePausedTurn(deps(sent), ARGS)).toEqual(verdict);
  });

  it("resends a phase rejection under the same update id before its verdict", async () => {
    const d = deps(
      { kind: "rejected", reason: "phase" },
      { kind: "answered", answer: { kind: "resumed" } },
    );

    expect(await resumePausedTurn(d, ARGS)).toEqual({ kind: "resumed" });
    expect(d.turnControl.send.mock.calls.map(([sent]) => sent.updateId)).toEqual([
      "turn-resume-turn-1-2",
      "turn-resume-turn-1-2",
    ]);
  });

  it("returns a phase rejection past its retries", async () => {
    const phase: TurnControlSent = { kind: "rejected", reason: "phase" };
    const d = deps(phase, phase, phase, phase);

    expect(await resumePausedTurn(d, ARGS)).toEqual({ kind: "rejected", reason: "phase" });
    expect(d.turnControl.send).toHaveBeenCalledTimes(4);
  });

  it("returns not_running for a turn with no row, and sends nothing", async () => {
    const d = deps({ kind: "answered", answer: { kind: "resumed" } });
    d.turnStore.getTurn.mockResolvedValue(undefined);

    expect(await resumePausedTurn(d, ARGS)).toEqual({ kind: "not_running" });
    expect(d.turnControl.send).not.toHaveBeenCalled();
  });

  it("throws on a resume answered abandoned", async () => {
    const d = deps({ kind: "answered", answer: { kind: "abandoned" } });

    await expect(resumePausedTurn(d, ARGS)).rejects.toThrow(/answered a resume abandoned/);
  });

  it("propagates a transport failure for the activity's retry", async () => {
    const d = deps();
    d.turnControl.send.mockRejectedValue(new Error("unavailable"));

    await expect(resumePausedTurn(d, ARGS)).rejects.toThrow("unavailable");
  });
});
