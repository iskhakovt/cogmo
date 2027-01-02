import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { pipelineGateKey } from "../../temporal/events.js";
import { fakeRunInTx } from "../../test/factories.js";
import { gateButtons } from "./gate-keyboard.js";
import {
  formatGateTimeout,
  gateQuestion,
  loadGateQuestion,
  waitingGates,
} from "./gate-question.js";
import type {
  PipelineRunRow,
  PipelineRunStore,
  PipelineRunWithDefinition,
  StagePosition,
} from "./store/index.js";
import { parkedAt, pipelineRunRow } from "./test-fixtures.js";
import type { Stage } from "./types.js";

const APPROVE: StagePosition = { id: "approve", index: 0 };
const gate: NonNullable<Stage["gate"]> = { timeout: "3d", onTimeout: { kind: "abort" } };
const approve: Stage = { id: "approve", kind: "gate", instructions: "Approve the plan?", gate };
const GATE_KEY = pipelineGateKey("run-1", 0, 0);

function pinned(run: Partial<PipelineRunRow>, stages: Stage[]): PipelineRunWithDefinition {
  return {
    run: pipelineRunRow({ id: "run-1", ...run }),
    definition: {
      id: "def-1",
      userId: "user-1",
      name: "issue-to-pr",
      version: 1,
      sourceText: "source",
      compiled: { name: "issue-to-pr", trigger: { kind: "command", phrase: "go" }, stages },
      active: true,
      createdAt: new Date("2026-12-08T08:00:00Z"),
    },
  };
}

function load(loaded: PipelineRunWithDefinition | undefined) {
  const runStore = mock<Pick<PipelineRunStore, "getRunWithDefinition">>();
  runStore.getRunWithDefinition.mockResolvedValue(loaded);
  return loadGateQuestion(
    { runInTx: fakeRunInTx, runStore },
    { runId: "run-1", gateKey: GATE_KEY },
  );
}

const textOf = (instructions: string) =>
  `🚦 Pipeline "issue-to-pr" — checkpoint "approve"\n\n${instructions}\n\nWaiting up to 3d for your decision.`;

describe("waitingGates", () => {
  it("asks at each gate a run of the conversation is parked at", async () => {
    const parked = pinned(parkedAt(APPROVE, 1), [approve]);
    const runStore = mock<Pick<PipelineRunStore, "listRunsParkedIn">>();
    runStore.listRunsParkedIn.mockResolvedValue([parked]);

    const asked = await fakeRunInTx((tx) => waitingGates({ runStore })(tx, "conv-1"));

    expect(asked).toEqual([gateQuestion(parked)]);
    expect(runStore.listRunsParkedIn).toHaveBeenCalledWith(expect.anything(), "conv-1");
  });
});

describe("loadGateQuestion", () => {
  it.each([0, 3])(
    "asks with the gate's names, instructions and deadline while the run is parked on it, at waiter %i",
    async (waiter) => {
      expect(await load(pinned(parkedAt(APPROVE, waiter), [approve]))).toEqual({
        text: textOf("Approve the plan?"),
        buttons: gateButtons("run-1", GATE_KEY),
      });
    },
  );

  it("leaves nothing out of the longest instructions", async () => {
    const instructions = "x".repeat(4_000);
    const question = await load(pinned(parkedAt(APPROVE, 0), [{ ...approve, instructions }]));
    expect(question?.text).toBe(textOf(instructions));
  });

  it("asks at a gate with no instructions", async () => {
    const bare: Stage = { id: "approve", kind: "gate", gate };
    expect((await load(pinned(parkedAt(APPROVE, 0), [bare])))?.text).toBe(textOf(""));
  });

  it("is null once the run has left the gate, or parked on another", async () => {
    const later: Stage = { ...approve, id: "sign-off" };
    expect(await load(pinned({ currentStage: "approve" }, [approve]))).toBeNull();
    expect(
      await load(pinned(parkedAt({ id: "sign-off", index: 1 }, 0), [approve, later])),
    ).toBeNull();
    expect(await load(undefined)).toBeNull();
  });
});

describe("formatGateTimeout", () => {
  it.each([
    [2 * 604_800_000, "2w"],
    [3 * 86_400_000, "3d"],
    [36 * 3_600_000, "36h"],
    [90 * 60_000, "90m"],
    [30_000, "0.5m"],
    [12_000, "0.2m"],
    [246_000, "4.1m"],
  ])("%i ms → %s", (ms, expected) => {
    expect(formatGateTimeout(ms)).toBe(expected);
  });
});
