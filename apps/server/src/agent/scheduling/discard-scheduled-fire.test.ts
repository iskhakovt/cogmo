import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import type { AgentStore, TargetedFire } from "../store/index.js";
import { discardScheduledFire } from "./discard-scheduled-fire.js";

const NOW = new Date("2026-05-14T09:30:00.000Z");
const FIELDS = {
  id: "fire-1",
  scheduleId: "schedule-1",
  target: { kind: "task", taskId: "task-1" } as const,
  scheduledFor: new Date("2026-05-14T09:00:00.000Z"),
  missedSlots: 0,
  expiresAt: null,
  createdAt: new Date("2026-05-14T09:00:01.000Z"),
};

function deps(fire: TargetedFire | undefined) {
  const agentStore = mock<Pick<AgentStore, "getFire" | "skipFire">>();
  agentStore.getFire.mockResolvedValue(fire);
  agentStore.skipFire.mockResolvedValue({ kind: "transitioned" });
  return { runInTx: fakeRunInTx, agentStore, clock: () => NOW };
}

describe("discardScheduledFire", () => {
  it("skips an owed fire as discarded, on the fire alone", async () => {
    const d = deps({ ...FIELDS, status: "owed" });
    expect(await discardScheduledFire(d, { fireId: "fire-1" })).toEqual({ kind: "discarded" });
    expect(d.agentStore.skipFire).toHaveBeenCalledWith(expect.anything(), "fire-1", {
      reason: "discarded",
      resolvedAt: NOW,
    });
  });

  it.each([
    [{ ...FIELDS, status: "dispatched", resolvedAt: NOW } as const, { kind: "dispatched" }],
    [
      { ...FIELDS, status: "skipped", skipReason: "expired", resolvedAt: NOW } as const,
      { kind: "skipped", reason: "expired" },
    ],
  ])("returns a resolved fire's state and writes nothing", async (fire, outcome) => {
    const d = deps(fire);
    expect(await discardScheduledFire(d, { fireId: "fire-1" })).toEqual(outcome);
    expect(d.agentStore.skipFire).not.toHaveBeenCalled();
  });

  it("returns not_found for a missing fire", async () => {
    const d = deps(undefined);
    expect(await discardScheduledFire(d, { fireId: "fire-1" })).toEqual({ kind: "not_found" });
    expect(d.agentStore.skipFire).not.toHaveBeenCalled();
  });

  it("throws when a fire read as owed matches no row", async () => {
    const d = deps({ ...FIELDS, status: "owed" });
    d.agentStore.skipFire.mockResolvedValue({ kind: "stale" });
    await expect(discardScheduledFire(d, { fireId: "fire-1" })).rejects.toThrow(/read as owed/);
  });
});
