import type { Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import type { NothingToSend } from "../../transport/delivery-router.js";
import type { VoiceProviderResolver } from "../../voice/resolver.js";
import type { AgentStore } from "../store/index.js";
import {
  type DeliverToSessionDeps,
  type DeliverToSessionOutcome,
  deliverToSession,
} from "./deliver-to-session.js";
import { frozenTools, replayTurnEnding, replyText } from "./replay-turn-ending.js";
import type { DeliverToSessionActivityArgs } from "./turn-activities.js";

export interface DeliverOwedReplyDeps extends DeliverToSessionDeps {
  agentStore: Pick<AgentStore, "getTurn" | "getTurnInputs" | "listTurnIterations">;
  voiceResolver?: VoiceProviderResolver;
}

/** The persisted reply as delivery reads it: its text and the messages its generated media come from. */
interface OwedReply {
  text: string;
  newMessages: Message[];
}

/**
 * `deliverToSession` over a delivery row of a completed turn, with the reply
 * loaded from the turn's rows by id (design/turn-workflow.md → Final
 * delivery): the kept messages and a degraded ending's apology, as
 * `persistTurn` wrote them, and the reply's text. The voice bundle comes from
 * the resolver when the activity runs.
 */
export async function deliverOwedReply(
  deps: DeliverOwedReplyDeps,
  args: DeliverToSessionActivityArgs,
): Promise<Result<DeliverToSessionOutcome, NothingToSend>> {
  const reply = await loadOwedReply(deps, args.turnId);
  return deliverToSession(deps, {
    deliveryId: args.deliveryId,
    conversationId: args.conversationId,
    reply,
    streams: args.streams,
    voiceBundle: await deps.voiceResolver?.(),
    turnLogger: logger.child({
      turnId: args.turnId,
      conversationId: args.conversationId,
      deliveryId: args.deliveryId,
    }),
  });
}

/**
 * The reply of a completed turn, from its iterations and frozen inputs. A
 * delivery row is written only by the turn's Complete, so a turn that is not
 * completed, lacks its inputs, or degraded with no apology is a bug.
 */
async function loadOwedReply(deps: DeliverOwedReplyDeps, turnId: string): Promise<OwedReply> {
  const { turn, inputs, rows } = await deps.runInTx(async (tx) => ({
    turn: await deps.agentStore.getTurn(tx, turnId),
    inputs: await deps.agentStore.getTurnInputs(tx, turnId),
    rows: await deps.agentStore.listTurnIterations(tx, turnId),
  }));
  const persisted = match(turn)
    .with({ status: "completed" }, () => true)
    .with({ status: P.union("open", "paused", "interrupted", "failed") }, undefined, () => false)
    .exhaustive();
  if (!persisted || inputs === undefined) {
    throw new Error(`deliverToSession: turn ${turnId} has no persisted reply`);
  }
  const replayed = replayTurnEnding(rows, frozenTools(inputs));
  const apology = match(replayed.ending)
    .returnType<string | null>()
    .with({ kind: "degraded", apology: P.string }, ({ apology: text }) => text)
    .with({ kind: "degraded" }, () => {
      throw new Error(`deliverToSession: turn ${turnId} degraded with no apology written`);
    })
    .with({ kind: P.union("final", "truncated") }, () => null)
    .exhaustive();
  return {
    text: replyText(replayed, apology),
    newMessages: [
      ...replayed.kept,
      ...(apology === null
        ? []
        : [{ role: "assistant" as const, content: [{ type: "text" as const, text: apology }] }]),
    ],
  };
}
