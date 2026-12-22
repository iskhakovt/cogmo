import { err } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../../test/factories.js";
import type { AttachmentStore } from "../../../transport/attachment-store.js";
import type { TurnRetentionStore } from "../../store/index.js";
import type { OwnerWorkflows } from "../reconcile/owner-workflows.js";
import { createTurnRetentionActivities } from "./create-turn-retention-activities.js";
import { sweepAgedDeliveries } from "./sweep-aged-deliveries.js";

vi.mock("./sweep-aged-deliveries.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sweep-aged-deliveries.js")>();
  return { sweepAgedDeliveries: vi.fn(actual.sweepAgedDeliveries) };
});

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("../../../logger.js", () => ({ logger: { child: () => log } }));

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
    store.listSweepableTurns.mockResolvedValue([{ turnId: "turn-1", mayHoldObjects: false }]);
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
      attachments: mock<AttachmentStore>(),
      random: () => 0,
      owners,
      now: () => NOW,
    });

    const sweep = await activities.sweepTurnRows({ batchSize: 100, maxBatches: 10 });

    expect(sweep).toEqual({
      turns: 2,
      deliveries: 4,
      lostDeliveries: 1,
      objects: 0,
      objectTurnsFailed: 0,
      objectTurnsWaiting: 0,
    });
    expect(order).toEqual(["terminal", "aged"]);
    const cutoff = new Date(NOW.getTime() - RETENTION_MS);
    expect(store.sweepTerminalTurns).toHaveBeenCalledWith(expect.anything(), {
      createdBefore: cutoff,
      toolRowsBefore: new Date(NOW.getTime() - 60 * 60_000),
      turnIds: ["turn-1"],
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

  it("reports a turn kept for a failed listing in its counts and a warning, by the error's class only", async () => {
    const store = mock<TurnRetentionStore>();
    store.listSweepableTurns.mockResolvedValue([{ turnId: "turn-1", mayHoldObjects: true }]);
    store.readSettledToolCalls.mockResolvedValue({ kind: "present", settled: [] });
    store.sweepTerminalTurns.mockResolvedValue({ turns: 0, deliveries: 0 });
    store.listAgedDeliveries.mockResolvedValue([]);
    store.deleteAgedDeliveries.mockResolvedValue({ deleted: 0, owed: 0 });
    const owners = mock<OwnerWorkflows>();
    owners.retentionMs.mockResolvedValue(RETENTION_MS);
    const attachments = mock<AttachmentStore>();
    attachments.list.mockResolvedValue(
      err({ kind: "request_failed", cause: new TypeError("SENTINEL private text") }),
    );
    const sweep = await createTurnRetentionActivities({
      runInTx: fakeRunInTx,
      turnRetentionStore: store,
      attachments,
      random: () => 0,
      owners,
      now: () => NOW,
    }).sweepTurnRows({ batchSize: 100, maxBatches: 10 });

    expect(sweep).toMatchObject({ turns: 0, objects: 0, objectTurnsFailed: 1 });
    expect(log.warn.mock.calls).toEqual([
      [{ turnId: "turn-1", operation: "list", errorClass: "TypeError" }, expect.any(String)],
      [expect.objectContaining({ objectTurnsFailed: 1 }), expect.any(String)],
    ]);
  });
});
