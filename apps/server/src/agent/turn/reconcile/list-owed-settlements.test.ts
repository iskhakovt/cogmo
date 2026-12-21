import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { FAKE_TX, fakeRunInTx } from "../../../test/factories.js";
import type { ReconcileTurnRow, TurnReconcileStore } from "../../store/index.js";
import { listOwedSettlements } from "./list-owed-settlements.js";
import { type OwnerStatus, type OwnerWorkflows, RECONCILE_GRACE_MS } from "./owner-workflows.js";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const OLD = ago(RECONCILE_GRACE_MS + 1);
const YOUNG = ago(RECONCILE_GRACE_MS - 1);

function row(n: number, createdAt: Date): ReconcileTurnRow {
  return {
    turnId: `turn-${n}`,
    conversationId: `conversation-${n}`,
    executionKey: `handle-message:wake-${n}`,
    createdAt,
  };
}

function setup(owed: ReadonlyArray<ReconcileTurnRow>, owners: Record<string, OwnerStatus>) {
  const store = mock<TurnReconcileStore>();
  store.listOwedSettlementTurns.mockImplementation(async (_tx, { afterId, limit }) =>
    owed.filter((r) => afterId === null || r.turnId > afterId).slice(0, limit),
  );
  const ownerPort = mock<OwnerWorkflows>();
  ownerPort.status.mockImplementation(async (id) => owners[id] ?? { kind: "unknown" });
  const deps = {
    runInTx: fakeRunInTx,
    turnReconcileStore: store,
    owners: ownerPort,
    now: () => NOW,
  };
  return { deps, store };
}

describe("listOwedSettlements", () => {
  it("re-drives past a closed owner's grace, and an unknown owner's once the row is past it", async () => {
    const { deps, store } = setup(
      [row(1, OLD), row(2, OLD), row(3, OLD), row(4, OLD), row(5, YOUNG)],
      {
        "handle-message:wake-1": { kind: "closed", closedAt: OLD },
        "handle-message:wake-2": { kind: "closed", closedAt: YOUNG },
        "handle-message:wake-3": { kind: "running" },
      },
    );

    const { settlements } = await listOwedSettlements(deps, { limit: 10 });

    expect(settlements).toEqual([
      { turnId: "turn-1", conversationId: "conversation-1" },
      { turnId: "turn-4", conversationId: "conversation-4" },
    ]);
    expect(store.listOwedSettlementTurns).toHaveBeenCalledWith(FAKE_TX, {
      afterId: null,
      limit: 10,
    });
  });

  it("returns at most the limit", async () => {
    const { deps } = setup([row(1, OLD), row(2, OLD), row(3, OLD)], {});
    const { settlements } = await listOwedSettlements(deps, { limit: 2 });
    expect(settlements.map((s) => s.turnId)).toEqual(["turn-1", "turn-2"]);
  });
});
