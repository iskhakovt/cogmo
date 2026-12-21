import type { Transactor } from "../../db/index.js";
import type { DeliveryRouter, ReplyRouting } from "../../transport/delivery-router.js";
import type { AgentStore } from "../store/index.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { Turn } from "../store/turns.js";
import { turnRouting } from "./inbound-batch.js";
import { type ReplyTargetParts, replyParts } from "./reply-deliveries.js";

export interface ResolveReplyTargetsDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getTurn" | "getConversation" | "getTurnInputs">;
  deliveryRouter: Pick<DeliveryRouter, "resolveReplyTargets">;
}

/** The sessions the turn's reply goes to, each with the parts it is owed and its batch capability. */
export interface ReplyTargets {
  targets: ReadonlyArray<ReplyTargetParts>;
}

/** A turn with what its ending reads: the turn row, its conversation's privacy and its frozen inputs. */
export interface EndingTurn {
  turn: Turn;
  routing: ReplyRouting;
  inputs: FrozenTurnInputsValue;
}

/**
 * The turn's reply targets (design/turn-workflow.md → Streaming and delivery):
 * the sessions the router resolves for the turn's routing (the `inbound_ids`
 * sessions with the receive-all overlay, or broadcast for a `scheduled`
 * batch), each with `text`, and `voice` where the frozen voice mode asks and
 * the session's adapter has `sendVoice`. A read: it writes nothing.
 *
 * @public `turnWorkflow`'s `resolveReplyTargets` activity, build step 5.
 */
export async function resolveReplyTargets(
  deps: ResolveReplyTargetsDeps,
  args: { turnId: string },
): Promise<ReplyTargets> {
  const { routing, inputs } = await loadEndingTurn(deps, args.turnId);
  const targets = await deps.deliveryRouter.resolveReplyTargets(routing);
  return {
    targets: targets.map(({ sessionId, voice, batch }) => ({
      sessionId,
      parts: replyParts(inputs.voiceMode, voice),
      batch,
    })),
  };
}

/**
 * The turn, its reply routing and its frozen inputs, in one read. A turn the
 * workflow ends was prepared, so missing inputs, a missing turn or a missing
 * conversation are bugs.
 */
export async function loadEndingTurn(
  deps: Pick<ResolveReplyTargetsDeps, "runInTx" | "agentStore">,
  turnId: string,
): Promise<EndingTurn> {
  return deps.runInTx(async (tx) => {
    const turn = await deps.agentStore.getTurn(tx, turnId);
    if (turn === undefined) throw new Error(`no turn ${turnId}`);
    const conversation = await deps.agentStore.getConversation(tx, turn.conversationId);
    if (conversation === undefined) throw new Error(`no conversation for turn ${turnId}`);
    const inputs = await deps.agentStore.getTurnInputs(tx, turnId);
    if (inputs === undefined) throw new Error(`turn ${turnId} has no frozen inputs`);
    return {
      turn,
      routing: {
        conversationId: turn.conversationId,
        isPrivate: conversation.isPrivate,
        routing: turnRouting(turn.batchSource, turn.inboundIds),
      },
      inputs,
    };
  });
}
