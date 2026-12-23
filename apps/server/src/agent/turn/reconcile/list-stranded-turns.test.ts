import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { FAKE_TX, fakeRunInTx } from "../../../test/factories.js";
import type { ReconcileTurnRow, TurnReconcileStore } from "../../store/index.js";
import { listStrandedTurns } from "./list-stranded-turns.js";
import { type OwnerStatus, type OwnerWorkflows, RECONCILE_GRACE_MS } from "./owner-workflows.js";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

function row(n: number): ReconcileTurnRow {
  return {
    turnId: `turn-${n}`,
    conversationId: `conversation-${n}`,
    executionKey: `handle-message:wake-${n}`,
    createdAt: ago(60 * 60_000),
  };
}

function setup(held: ReadonlyArray<ReconcileTurnRow>, owners: Record<string, OwnerStatus>) {
  const store = mock<TurnReconcileStore>();
  store.listHeldTurns.mockImplementation(async (_tx, { afterId, limit }) =>
    held.filter((r) => afterId === null || r.turnId > afterId).slice(0, limit),
  );
  const ownerPort = mock<OwnerWorkflows>();
  ownerPort.status.mockImplementation(async (id) => owners[id] ?? { kind: "unknown" });
  const deps = {
    runInTx: fakeRunInTx,
    turnReconcileStore: store,
    owners: ownerPort,
    now: () => NOW,
  };
  return { deps, store, ownerPort };
}

describe("listStrandedTurns", () => {
  it("returns held turns whose workflow closed past the grace or is unknown", async () => {
    const { deps, store, ownerPort } = setup([row(1), row(2), row(3), row(4)], {
      "handle-message:wake-1": { kind: "closed", closedAt: ago(RECONCILE_GRACE_MS + 1) },
      "handle-message:wake-2": { kind: "closed", closedAt: ago(RECONCILE_GRACE_MS - 1) },
      "handle-message:wake-3": { kind: "running" },
    });

    const { turns } = await listStrandedTurns(deps, { limit: 10 });

    expect(turns).toEqual([
      { turnId: "turn-1", conversationId: "conversation-1", executionKey: "handle-message:wake-1" },
      { turnId: "turn-4", conversationId: "conversation-4", executionKey: "handle-message:wake-4" },
    ]);
    expect(ownerPort.status.mock.calls.map(([id]) => id)).toEqual([
      "handle-message:wake-1",
      "handle-message:wake-2",
      "handle-message:wake-3",
      "handle-message:wake-4",
    ]);
    expect(store.listHeldTurns).toHaveBeenCalledWith(FAKE_TX, { afterId: null, limit: 10 });
  });

  it("returns at most the limit, past healthy turns", async () => {
    const { deps } = setup([row(1), row(2), row(3), row(4), row(5)], {
      "handle-message:wake-1": { kind: "running" },
      "handle-message:wake-2": { kind: "running" },
    });

    const { turns } = await listStrandedTurns(deps, { limit: 2 });

    expect(turns.map((t) => t.turnId)).toEqual(["turn-3", "turn-4"]);
  });
});
