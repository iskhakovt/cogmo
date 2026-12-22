import { ok, type Result } from "neverthrow";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import { cooldownLapseArmedEvent } from "../cooldown-lapse-armed-event.js";
import type { AgentStore } from "../store/index.js";
import type { CooldownState } from "../store/schema.js";
import { dayBefore, type Handover } from "./handover.js";
import { type OweInBatchesDeps, oweInBatches } from "./owe-again.js";

export interface RearmCooldownLapsesDeps extends OweInBatchesDeps {
  agentStore: Pick<AgentStore, "listWaitingCooldowns">;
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
  const waiting = await deps.runInTx((tx) =>
    deps.agentStore.listWaitingCooldowns(tx, { createdBefore: handover.createdAt }),
  );
  const events = waiting
    .flatMap(({ conversationId, cooldown }) =>
      lapsingEpoch(conversationId, cooldown, dayBefore(handover)),
    )
    .map(cooldownLapseArmedEvent);
  return ok(await oweInBatches(deps, "cooldown-lapse", events));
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
