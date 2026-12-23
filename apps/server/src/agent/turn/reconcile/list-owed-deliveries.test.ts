import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { FAKE_TX, fakeRunInTx } from "../../../test/factories.js";
import type {
  CurrentCutover,
  CutoverStore,
  ReconcileDeliveryRow,
  TurnReconcileStore,
} from "../../store/index.js";
import { listOwedDeliveries } from "./list-owed-deliveries.js";
import { type OwnerStatus, type OwnerWorkflows, RECONCILE_GRACE_MS } from "./owner-workflows.js";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const DAY_MS = 86_400_000;

function row(n: number): ReconcileDeliveryRow {
  return {
    deliveryId: `delivery-${n}`,
    conversationId: `conversation-${n}`,
    turnId: `turn-${n}`,
    ownerWorkflowId: `handle-message:wake-${n}`,
    createdAt: ago(60 * 60_000),
  };
}

const handedOverAt = (createdAt: Date): CurrentCutover => ({
  id: "cutover-1",
  kind: "temporal_rebuild",
  status: "done",
  namespaceId: "namespace-1",
  createdAt,
});

/** The handover is older than every row unless a test says otherwise. */
function setup(
  owed: ReadonlyArray<ReconcileDeliveryRow>,
  owners: Record<string, OwnerStatus>,
  handover = handedOverAt(ago(DAY_MS)),
) {
  const cutoverStore = mock<CutoverStore>();
  cutoverStore.findCurrentCutover.mockResolvedValue(handover);
  const store = mock<TurnReconcileStore>();
  store.listOwedTurnDeliveries.mockImplementation(async (_tx, { afterId, limit }) =>
    owed.filter((r) => afterId === null || r.deliveryId > afterId).slice(0, limit),
  );
  const ownerPort = mock<OwnerWorkflows>();
  ownerPort.status.mockImplementation(async (id) => owners[id] ?? { kind: "unknown" });
  ownerPort.retentionMs.mockResolvedValue(3 * DAY_MS);
  const deps = {
    runInTx: fakeRunInTx,
    turnReconcileStore: store,
    cutoverStore,
    owners: ownerPort,
    now: () => NOW,
  };
  return { deps, store, ownerPort, cutoverStore };
}

describe("listOwedDeliveries", () => {
  it("returns rows of an owner closed past the grace, leaving running owners and unknown ones of the current handover", async () => {
    const { deps, ownerPort } = setup([row(1), row(2), row(3), row(4)], {
      "handle-message:wake-1": { kind: "closed", closedAt: ago(RECONCILE_GRACE_MS + 1) },
      "handle-message:wake-2": { kind: "closed", closedAt: ago(RECONCILE_GRACE_MS - 1) },
      "handle-message:wake-3": { kind: "running" },
    });

    const { deliveries } = await listOwedDeliveries(deps, { limit: 10 });

    expect(deliveries).toEqual([
      { deliveryId: "delivery-1", conversationId: "conversation-1", turnId: "turn-1" },
    ]);
    expect(ownerPort.status.mock.calls.map(([id]) => id)).toEqual([
      "handle-message:wake-1",
      "handle-message:wake-2",
      "handle-message:wake-3",
      "handle-message:wake-4",
    ]);
  });

  it("reads only rows younger than the namespace's retention, read once per scan", async () => {
    const { deps, store, ownerPort } = setup([row(1), row(2), row(3)], {});

    await listOwedDeliveries(deps, { limit: 1 });

    expect(ownerPort.retentionMs).toHaveBeenCalledTimes(1);
    expect(store.listOwedTurnDeliveries.mock.calls.length).toBeGreaterThan(1);
    for (const [tx, page] of store.listOwedTurnDeliveries.mock.calls) {
      expect(tx).toBe(FAKE_TX);
      expect(page.createdAfter).toEqual(ago(3 * DAY_MS));
    }
  });

  it("returns a row whose unknown owner predates the current handover, and leaves a later one", async () => {
    const handover = handedOverAt(ago(30 * 60_000));
    const before = { ...row(1), createdAt: ago(30 * 60_000 + 1) };
    const after = { ...row(2), createdAt: ago(30 * 60_000) };
    const running = { ...row(3), createdAt: before.createdAt };
    const { deps, cutoverStore } = setup(
      [before, after, running],
      { "handle-message:wake-3": { kind: "running" } },
      handover,
    );

    const { deliveries } = await listOwedDeliveries(deps, { limit: 10 });

    expect(deliveries.map(({ deliveryId }) => deliveryId)).toEqual(["delivery-1"]);
    expect(cutoverStore.findCurrentCutover).toHaveBeenCalledTimes(1);
  });

  it("leaves a row of an unknown owner when no handover is recorded, and returns a closed owner's", async () => {
    const { deps, cutoverStore } = setup([row(1), row(2)], {
      "handle-message:wake-2": { kind: "closed", closedAt: ago(RECONCILE_GRACE_MS + 1) },
    });
    cutoverStore.findCurrentCutover.mockResolvedValue(undefined);

    const { deliveries } = await listOwedDeliveries(deps, { limit: 10 });

    expect(deliveries.map(({ deliveryId }) => deliveryId)).toEqual(["delivery-2"]);
  });
});
