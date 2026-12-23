import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { OwedEventRelay } from "../../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../../temporal/store/index.js";
import { fakeRunInTx } from "../../../test/factories.js";
import type { CutoverStore, TurnReconcileStore } from "../../store/index.js";
import { createTurnReconcileActivities } from "./create-turn-reconcile-activities.js";
import type { OwnerWorkflows } from "./owner-workflows.js";

const STRANDED = {
  turnId: "turn-1",
  conversationId: "conversation-1",
  executionKey: "handle-message:wake-1",
};

function activities(failTurn: Parameters<typeof createTurnReconcileActivities>[0]["failTurn"]) {
  return createTurnReconcileActivities({
    runInTx: fakeRunInTx,
    turnReconcileStore: mock<TurnReconcileStore>(),
    cutoverStore: mock<CutoverStore>(),
    owners: mock<OwnerWorkflows>(),
    now: () => new Date(),
    owedEvents: mock<OwedEventStore>(),
    relay: mock<OwedEventRelay>(),
    failTurn,
  });
}

describe("createTurnReconcileActivities", () => {
  it("returns the abandon's verdict, and a deleted conversation as an outcome", async () => {
    const failed = activities(
      vi.fn().mockResolvedValue(ok({ kind: "failed", turnId: "turn-1", stageRun: null })),
    );
    expect(await failed.abandonTurn(STRANDED)).toEqual({
      ok: true,
      value: { kind: "failed", turnId: "turn-1", stageRun: null },
    });
    const gone = activities(vi.fn().mockResolvedValue(err({ kind: "conversation_not_found" })));
    expect(await gone.abandonTurn(STRANDED)).toEqual({
      ok: false,
      error: { kind: "conversation_not_found" },
    });
  });
});
