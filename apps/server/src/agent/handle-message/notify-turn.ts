/**
 * The turn's notices to its conversation (design/turn-workflow.md →
 * Activities): the in-cooldown notice for a wake admission turned away, and
 * the failure notice of a failed turn. Each decides from the rows it reads
 * when it runs, and sends through `notifyConversation`, which reaches every
 * active session of the conversation. Best-effort: the workflow goes on
 * whether or not a notice reached anyone. Log lines carry ids and kinds only.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import { buildInCooldownReply, isInCooldown } from "../cooldown.js";
import type { AgentStore } from "../store/index.js";
import type { Turn } from "../store/turns.js";
import type { NotifyInCooldownArgs, NotifyTurnFailureArgs } from "./turn-activities.js";
import { owesFailureNotice } from "./turn-report-kind.js";

export interface NotifyTurnDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getTurn" | "lockConversationForTurn">;
  deliveryRouter: Pick<DeliveryRouter, "notifyConversation">;
}

/** What a failed turn tells its conversation: the rows wait for the user's next message. */
const TURN_FAILURE_NOTICE =
  "I hit an error processing your last message and won't keep retrying. Please try again.";

/**
 * The in-cooldown notice, built from the cooldown as it stands when the
 * notice runs, on the database's clock: a cooldown that has lapsed since
 * admission, one whose epoch is no longer the one admission found, or a
 * conversation since deleted, gets nothing.
 */
export async function notifyInCooldown(
  deps: NotifyTurnDeps,
  args: NotifyInCooldownArgs,
): Promise<void> {
  const log = logger.child({ conversationId: args.conversationId });
  const locked = await deps.runInTx((tx) =>
    deps.agentStore.lockConversationForTurn(tx, args.conversationId),
  );
  const cooldown = locked?.cooldownState ?? null;
  if (
    locked === undefined ||
    cooldown === null ||
    cooldown.lastErroredAt !== args.lastErroredAt ||
    !isInCooldown(cooldown, locked.now)
  ) {
    log.info("the cooldown admission found is no longer open; no in-cooldown notice");
    return;
  }
  await deps.deliveryRouter.notifyConversation(
    args.conversationId,
    buildInCooldownReply(cooldown, locked.now),
  );
}

/**
 * The failure notice (design/turn-workflow.md → `turns`, the kind table): sent
 * for a turn failed with a kind whose own rows wait for the next arrival, and
 * where no turn was admitted. A turn whose rows its settlement wake retries
 * (`abandoned`), one with none left (`rows_deleted`), a completed one and one
 * still open get none.
 */
export async function notifyTurnFailure(
  deps: NotifyTurnDeps,
  args: NotifyTurnFailureArgs,
): Promise<void> {
  const { turnId } = args;
  const log = logger.child({ conversationId: args.conversationId, turnId });
  const turn =
    turnId === null ? null : await deps.runInTx((tx) => deps.agentStore.getTurn(tx, turnId));
  if (turn === undefined) throw new Error(`notifyTurnFailure: no turn ${turnId}`);
  if (!turnOwesFailureNotice(turn)) {
    log.info({ status: turn?.status }, "the turn owes no failure notice");
    return;
  }
  await deps.deliveryRouter.notifyConversation(args.conversationId, TURN_FAILURE_NOTICE);
}

/** No turn owes the notice; a failed one by its kind; a completed or held one none. */
function turnOwesFailureNotice(turn: Turn | null): boolean {
  return match(turn)
    .with(null, () => true)
    .with({ status: "failed" }, ({ failureKind }) => owesFailureNotice(failureKind))
    .with({ status: "completed" }, { status: "open" }, { status: "paused" }, () => false)
    .exhaustive();
}
