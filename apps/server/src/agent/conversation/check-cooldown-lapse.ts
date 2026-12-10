/**
 * The lapse wake's check (design/turn-batching.md → After a failure): the
 * conversation's cooldown against the database's `now()`, for the epoch one
 * write armed, known by that write's key. A read: its retry reads again.
 */

import type { Transactor } from "../../db/index.js";
import { cooldownEndsAt } from "../cooldown.js";
import type { ConversationStore } from "../store/index.js";

export interface CheckCooldownLapseDeps {
  runInTx: Transactor;
  conversationStore: Pick<ConversationStore, "readCooldownAt">;
}

export interface CheckCooldownLapseArgs {
  conversationId: string;
  /** The key of the write that armed the wake's epoch. */
  writeKey: string;
}

/**
 * `wait`: the epoch is still open, for `remainingMs` on the database's clock.
 * `lapsed`: the epoch elapsed, or the cooldown was cleared. `superseded`: a
 * newer write's epoch holds the conversation, or the conversation is gone.
 */
export type CooldownLapse =
  | { kind: "wait"; remainingMs: number }
  | { kind: "lapsed" }
  | { kind: "superseded" };

export async function checkCooldownLapse(
  deps: CheckCooldownLapseDeps,
  args: CheckCooldownLapseArgs,
): Promise<CooldownLapse> {
  const read = await deps.runInTx((tx) =>
    deps.conversationStore.readCooldownAt(tx, args.conversationId),
  );
  if (read === undefined) return { kind: "superseded" };
  const { cooldownState, now } = read;
  if (cooldownState === null) return { kind: "lapsed" };
  if (cooldownState.writeKey !== args.writeKey) return { kind: "superseded" };
  const remainingMs = cooldownEndsAt(cooldownState).getTime() - now.getTime();
  return remainingMs > 0 ? { kind: "wait", remainingMs } : { kind: "lapsed" };
}
