import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../../db/index.js";
import type { OwedEventRelay } from "../../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../../temporal/store/index.js";
import { FAKE_TX } from "../../../test/factories.js";
import type { TurnReconcileStore } from "../../store/index.js";
import { rewakeSettlement } from "./rewake-settlement.js";

const SETTLEMENT = { turnId: "turn-1", conversationId: "conversation-1" };

function setup(transition: Awaited<ReturnType<TurnReconcileStore["redriveSettlementWake"]>>) {
  const order: string[] = [];
  const store = mock<TurnReconcileStore>();
  store.redriveSettlementWake.mockImplementation(async () => {
    order.push("redrive");
    return transition;
  });
  const owedEvents = mock<OwedEventStore>();
  owedEvents.record.mockImplementation(async () => {
    order.push("record");
    return [];
  });
  const relay = mock<OwedEventRelay>();
  relay.wake.mockImplementation(async () => {
    order.push("wake");
  });
  const runInTx: Transactor = async (cb) => {
    order.push("begin");
    const result = await cb(FAKE_TX);
    order.push("commit");
    return result;
  };
  return {
    deps: { runInTx, turnReconcileStore: store, owedEvents, relay },
    store,
    owedEvents,
    relay,
    order,
  };
}

describe("rewakeSettlement", () => {
  it("records the re-drive and moves the wake to redriven in one transaction, then wakes the relay", async () => {
    const { deps, store, owedEvents, order } = setup({ kind: "redriven" });

    expect(await rewakeSettlement(deps, SETTLEMENT)).toEqual({ kind: "rewoken" });

    expect(store.redriveSettlementWake).toHaveBeenCalledWith(FAKE_TX, "turn-1");
    expect(owedEvents.record).toHaveBeenCalledWith(FAKE_TX, [
      expect.objectContaining({
        name: "inbound/ready",
        id: "turn-settled-turn-1:redrive",
        data: {
          conversationId: "conversation-1",
          triggerInboundId: null,
          origin: "settlement",
          turnId: "turn-1",
        },
      }),
    ]);
    expect(order).toEqual(["begin", "redrive", "record", "commit", "wake"]);
  });

  it.each([[{ kind: "stale" as const }], [{ kind: "not_found" as const }]])(
    "records nothing and wakes nothing when the guard finds %o",
    async (transition) => {
      const { deps, owedEvents, relay } = setup(transition);

      expect(await rewakeSettlement(deps, SETTLEMENT)).toEqual({ kind: "stale" });

      expect(owedEvents.record).not.toHaveBeenCalled();
      expect(relay.wake).not.toHaveBeenCalled();
    },
  );
});
