import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../../test/factories.js";
import type { TurnRetentionStore } from "../../store/index.js";
import type { OwnerWorkflows } from "../reconcile/owner-workflows.js";
import { createTurnRetentionActivities } from "./create-turn-retention-activities.js";
import { sweepAgedDeliveries } from "./sweep-aged-deliveries.js";

vi.mock("./sweep-aged-deliveries.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sweep-aged-deliveries.js")>();
  return { sweepAgedDeliveries: vi.fn(actual.sweepAgedDeliveries) };
});

const heartbeats = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../../temporal/heartbeat.js", () => ({
  heartbeating: <T>(work: (signal: AbortSignal) => Promise<T>) => {
    heartbeats.count += 1;
    return work(new AbortController().signal);
  },
}));

const NOW = new Date("2026-12-21T12:00:00.000Z");
const RETENTION_MS = 30 * 86_400_000;

describe("sweepTurnRows", () => {
  it("cuts off at the namespace's retention and runs the terminal path before the age path", async () => {
    const store = mock<TurnRetentionStore>();
    const order: string[] = [];
    store.sweepTerminalTurns.mockImplementation(async () => {
      order.push("terminal");
      return { turns: 2, deliveries: 3 };
    });
    store.listAgedDeliveries.mockImplementation(async () => {
      order.push("aged");
      return [{ deliveryId: "delivery-1", ownerWorkflowId: "handle-message:a" }];
    });
    store.deleteAgedDeliveries.mockResolvedValue({ deleted: 1, owed: 1 });
    const owners = mock<OwnerWorkflows>();
    owners.retentionMs.mockResolvedValue(RETENTION_MS);
    owners.status.mockResolvedValue({ kind: "unknown" });
    const activities = createTurnRetentionActivities({
      runInTx: fakeRunInTx,
      turnRetentionStore: store,
      owners,
      now: () => NOW,
    });

    const sweep = await activities.sweepTurnRows({ batchSize: 100, maxBatches: 10 });

    expect(sweep).toEqual({ turns: 2, deliveries: 4, lostDeliveries: 1 });
    expect(order).toEqual(["terminal", "aged"]);
    const cutoff = new Date(NOW.getTime() - RETENTION_MS);
    expect(store.sweepTerminalTurns).toHaveBeenCalledWith(expect.anything(), {
      createdBefore: cutoff,
      limit: 100,
    });
    expect(store.deleteAgedDeliveries).toHaveBeenCalledWith(expect.anything(), {
      deliveryIds: ["delivery-1"],
      createdBefore: cutoff,
    });
    expect(owners.retentionMs).toHaveBeenCalledTimes(1);
    expect(heartbeats.count).toBe(1);
    expect(vi.mocked(sweepAgedDeliveries).mock.calls[0]?.[1].deadline).toEqual(
      new Date(NOW.getTime() + 3 * 60_000),
    );
  });
});
