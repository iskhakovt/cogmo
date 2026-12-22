import { ok, type Result } from "neverthrow";
import type { Transaction, Transactor } from "../../db/index.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import { type OwedEventStore, type RecordedEvent, refusedOf } from "../../temporal/store/index.js";
import { cooldownLapseArmedEvent } from "../cooldown-lapse-armed-event.js";
import type { AgentStore } from "../store/index.js";
import type { CooldownState } from "../store/schema.js";
import { dayBefore, type Handover } from "./handover.js";
import { reportRefused } from "./report-refused.js";

export interface RearmCooldownLapsesDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listWaitingCooldowns">;
  owedEvents: Pick<OwedEventStore, "record" | "findRecorded">;
}

interface Epoch {
  conversationId: string;
  writeKey: string;
  cooldownSeconds: number;
}

/**
 * The cooldown lapses' re-arm: `conversation/cooldown/lapse-armed` owed, under
 * the arming write's id, for a cooldown of one failure armed within the day
 * before the handover in a conversation with a waiting row. The wake sleeps
 * the cooldown's length and checks its epoch, so it wakes the rows whether the
 * deadline is ahead or past. A cooldown armed under no write key names no
 * epoch and is skipped. Resolves to the number of lapses owed.
 */
export async function rearmCooldownLapses(
  deps: RearmCooldownLapsesDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const { owed, refused } = await deps.runInTx(async (tx) => {
    const waiting = await deps.agentStore.listWaitingCooldowns(tx, {
      createdBefore: handover.createdAt,
    });
    const epochs = waiting.flatMap(({ conversationId, cooldown }) =>
      lapsingEpoch(conversationId, cooldown, dayBefore(handover)),
    );
    const outcomes: RecordedEvent[] = [];
    for (const epoch of epochs) outcomes.push(await owe(tx, deps, epoch));
    return { owed: epochs.length, refused: refusedOf(outcomes) };
  });
  reportRefused("cooldown-lapse", refused);
  return ok(owed - refused.length);
}

/** The epoch whose lapse wakes the conversation's rows, when the cooldown has one. */
function lapsingEpoch(
  conversationId: string,
  { consecutiveFailures, lastErroredAt, writeKey, cooldownSeconds }: CooldownState,
  after: Date,
): Epoch[] {
  // A streak's later failures arm no lapse wake.
  if (consecutiveFailures !== 1 || writeKey === undefined) return [];
  if (Date.parse(lastErroredAt) <= after.getTime()) return [];
  return [{ conversationId, writeKey, cooldownSeconds }];
}

/** The epoch's event as it is recorded, whatever caps it carries, or recorded here. */
async function owe(
  tx: Transaction,
  { owedEvents }: RearmCooldownLapsesDeps,
  epoch: Epoch,
): Promise<RecordedEvent> {
  const event = cooldownLapseArmedEvent(epoch);
  const recorded = await owedEvents.findRecorded(tx, event.id);
  if (recorded !== undefined) return recorded;
  await owedEvents.record(tx, [event]);
  return { kind: "owed" };
}
