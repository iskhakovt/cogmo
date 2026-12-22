/**
 * An operator's wake for a conversation's stranded rows
 * (design/turn-workflow.md → Stranded work and the reconciler): an owed
 * `inbound/ready` with `origin: "window"` and no trigger, routed like any
 * window wake with no trigger row. It names no row, so admission takes the
 * conversation's pending rows and, in a cooldown, sends no notice.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { inboundReady } from "../../temporal/events.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { AgentStore } from "../store/index.js";

export interface RecordOperatorWakeDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getConversation" | "listPendingInbound">;
  owedEvents: Pick<OwedEventStore, "record">;
}

export interface RecordOperatorWakeArgs {
  conversationId: string;
  /**
   * Minted once per operator request, before the first attempt: every
   * attempt records the event under `operator-wake-<wakeId>`, so a retried
   * transaction records it once.
   */
  wakeId: string;
}

/**
 * `recorded`: the wake is owed, and the relay publishes it; `pendingCount`
 * is how many pending rows the transaction read. `nothing_pending`: the
 * conversation has no pending row, and nothing is recorded.
 */
export type RecordOperatorWakeOutcome =
  { kind: "recorded"; eventId: string; pendingCount: number } | { kind: "nothing_pending" };

/** The conversation does not exist; nothing is recorded. */
export interface RecordOperatorWakeError {
  kind: "conversation_not_found";
}

function operatorWakeEventId(wakeId: string): string {
  return `operator-wake-${wakeId}`;
}

export async function recordOperatorWake(
  deps: RecordOperatorWakeDeps,
  args: RecordOperatorWakeArgs,
): Promise<Result<RecordOperatorWakeOutcome, RecordOperatorWakeError>> {
  const eventId = operatorWakeEventId(args.wakeId);
  return deps.runInTx(
    async (tx): Promise<Result<RecordOperatorWakeOutcome, RecordOperatorWakeError>> => {
      const conversation = await deps.agentStore.getConversation(tx, args.conversationId);
      if (conversation === undefined) return err({ kind: "conversation_not_found" });
      const pending = await deps.agentStore.listPendingInbound(tx, args.conversationId);
      if (pending.length === 0) return ok({ kind: "nothing_pending" });
      const [recorded] = await deps.owedEvents.record(tx, [
        {
          ...inboundReady.create({
            conversationId: args.conversationId,
            triggerInboundId: null,
            origin: "window",
          }),
          id: eventId,
        },
      ]);
      // `record` returns one outcome per distinct event id.
      if (recorded === undefined) throw new Error(`operator wake: no outcome for ${eventId}`);
      return match(recorded)
        .returnType<Result<RecordOperatorWakeOutcome, RecordOperatorWakeError>>()
        .with({ kind: "owed" }, () =>
          ok({ kind: "recorded", eventId, pendingCount: pending.length }),
        )
        .with({ kind: "refused" }, ({ reason }) => {
          // The id is fresh per request, so no earlier row holds it.
          throw new Error(`operator wake: ${eventId} was recorded before and refused (${reason})`);
        })
        .exhaustive();
    },
  );
}
