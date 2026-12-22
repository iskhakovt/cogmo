/**
 * The reconciler's re-drive of a settlement wake no admission consumed
 * (design/turn-workflow.md → Stranded work and the reconciler): the wake
 * recorded again as an owed `inbound/ready`, id
 * `turn-settled-<turnId>:redrive`, and `settlement_wake` `owed` → `redriven`,
 * in one transaction. The scan reads only `owed`, so a turn is re-driven once
 * whatever the relay does; Consume moves `owed` or `redriven` to `consumed`,
 * so whichever wake admission meets second is a no-op. A retry after the
 * commit finds `redriven` and records nothing.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import { buildTurnSettledEvent } from "../../../temporal/events.js";
import type { OwedEventRelay } from "../../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../../temporal/store/index.js";
import type {
  OwedSettlement,
  RewakeSettlementVerdict,
} from "../../handle-message/turn-activities.js";
import type { TurnReconcileStore } from "../../store/index.js";

export interface RewakeSettlementDeps {
  runInTx: Transactor;
  turnReconcileStore: Pick<TurnReconcileStore, "redriveSettlementWake">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/** The settlement wake's re-drive: its own id, so the relay never dedups it against the first. */
function buildRedrivenSettlementEvent(data: OwedSettlement) {
  const settled = buildTurnSettledEvent(data);
  return { ...settled, id: `${settled.id}:redrive` };
}

export async function rewakeSettlement(
  deps: RewakeSettlementDeps,
  args: OwedSettlement,
): Promise<RewakeSettlementVerdict> {
  const verdict = await deps.runInTx(async (tx) =>
    match(await deps.turnReconcileStore.redriveSettlementWake(tx, args.turnId))
      .returnType<Promise<RewakeSettlementVerdict>>()
      .with({ kind: "redriven" }, async () => {
        await deps.owedEvents.record(tx, [buildRedrivenSettlementEvent(args)]);
        return { kind: "rewoken" };
      })
      .with({ kind: "stale" }, { kind: "not_found" }, async () => ({ kind: "stale" }))
      .exhaustive(),
  );
  // After the commit; the relay's own period covers a lost wake.
  match(verdict)
    .with({ kind: "rewoken" }, () => void deps.relay.wake())
    .with({ kind: "stale" }, () => undefined)
    .exhaustive();
  return verdict;
}
