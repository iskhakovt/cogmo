import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import { isGateParked } from "./is-gate-parked.js";
import type { PipelineRunRow, PipelineRunStore } from "./store/index.js";
import { parkedAt, pipelineRunRow } from "./test-fixtures.js";

const APPROVE = { id: "approve", index: 1 };

function check(row: Partial<PipelineRunRow> | undefined, waiter = 0) {
  const runStore = mock<Pick<PipelineRunStore, "getRun">>();
  runStore.getRun.mockResolvedValue(row && pipelineRunRow(row));
  return isGateParked(
    { runInTx: fakeRunInTx, runStore },
    { runId: "run-1", gateKey: "run-1:1:0", waiter },
  );
}

describe("isGateParked", () => {
  it("is true for the current waiter of a run parked on the gate", async () => {
    expect(await check(parkedAt(APPROVE, 0))).toBe(true);
    expect(await check(parkedAt(APPROVE, 2), 2)).toBe(true);
  });

  it("is false for a waiter another has replaced", async () => {
    expect(await check(parkedAt(APPROVE, 1), 0)).toBe(false);
  });

  it("is false for a run parked on another gate or another iteration of it", async () => {
    expect(await check(parkedAt({ id: "sign-off", index: 2 }, 0))).toBe(false);
    expect(await check({ ...parkedAt(APPROVE, 0), iteration: 1 })).toBe(false);
  });

  it("is false for a run that has left the gate, its checkpoint kept or not", async () => {
    const onGate = { currentStage: "approve", stageIndex: 1 };
    expect(await check({ ...onGate, status: "running" })).toBe(false);
    expect(await check({ ...parkedAt(APPROVE, 0), status: "cancelled" })).toBe(false);
    expect(await check({ ...parkedAt(APPROVE, 0), status: "failed" })).toBe(false);
  });

  it("is false for a run that doesn't exist", async () => {
    expect(await check(undefined)).toBe(false);
  });
});
