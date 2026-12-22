import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { agentIterations } from "../../metrics.js";
import { reportInTurnViolation } from "../in-turn-violation.js";
import type { StageTurnEnded } from "../pipeline/end-stage-turn.js";
import type { AgentStore } from "../store/index.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { TurnIterationWithResults } from "../store/turn-iterations.js";
import type { Turn } from "../store/turns.js";
import { toStoredMessage } from "../stored-content.js";
import { type LoopRequests, rowHeads } from "../transcript-head.js";
import { type CompleteTurnDeps, completedStage, completeTurn } from "../turn/complete-turn.js";
import { type RebuildTurnViewDeps, rebuildTurnViewAt } from "./rebuild-turn-view.js";
import { frozenTools, replayTurnEnding, replyMediaPaths, replyText } from "./replay-turn-ending.js";
import { firstDivergingRequest } from "./replayed-heads.js";
import {
  planReplyDeliveries,
  type ReplyTargetParts,
  type SessionStream,
} from "./reply-deliveries.js";
import { requestClass } from "./request-class.js";

export interface PersistTurnRowsDeps
  extends Omit<RebuildTurnViewDeps, "agentStore" | "transportStore"> {
  agentStore: RebuildTurnViewDeps["agentStore"] &
    CompleteTurnDeps["turnStore"] &
    CompleteTurnDeps["transcriptStore"] &
    Pick<AgentStore, "getTurnInputs" | "listTurnIterations">;
  transportStore: RebuildTurnViewDeps["transportStore"] & CompleteTurnDeps["deliveryStore"];
  owedEvents: CompleteTurnDeps["owedEvents"];
  relay: CompleteTurnDeps["relay"];
  stageRuns: CompleteTurnDeps["stageRuns"];
}

export interface PersistTurnRowsArgs {
  turnId: string;
  /** `resolveReplyTargets`'s result. */
  targets: ReadonlyArray<ReplyTargetParts>;
  /** `finishStream(complete)`'s sessions: each one's text coverage and sent media. */
  streamed: ReadonlyArray<SessionStream>;
}

/**
 * Complete's outcome. `persisted` names the reply row; `clearedCooldownEpoch`
 * is the cooldown epoch this call cleared, null on a replay of a committed
 * Complete, whose attempt cleared it; `stage` is what it did to a pipeline
 * turn's run, null for a chat turn. `turn_failed`: the turn failed first, and
 * nothing was written.
 */
export type PersistedTurn =
  | {
      kind: "persisted";
      replyMessageId: string;
      clearedCooldownEpoch: string | null;
      stage: StageTurnEnded | null;
    }
  | { kind: "turn_failed" };

/**
 * The turn's Complete ({@link completeTurn}): the kept messages and a degraded
 * ending's apology, each assistant row with its head, the turn `completed`,
 * the delivery rows ({@link planReplyDeliveries}), the cooldown clear and the
 * settlement wake, in one transaction under Complete's guard
 * (design/turn-workflow.md → The ending).
 */
export async function persistTurnRows(
  deps: PersistTurnRowsDeps,
  args: PersistTurnRowsArgs,
): Promise<PersistedTurn> {
  const read = await deps.runInTx(async (tx) => {
    const turn = await deps.agentStore.getTurn(tx, args.turnId);
    if (turn === undefined) throw new Error(`persistTurn: no turn ${args.turnId}`);
    return {
      turn,
      inputs: await deps.agentStore.getTurnInputs(tx, args.turnId),
      rows: await deps.agentStore.listTurnIterations(tx, args.turnId),
    };
  });
  // A paused turn is not runnable: the run that holds it reads `turn_failed` and leaves it.
  return match(read.turn)
    .returnType<Promise<PersistedTurn>>()
    .with({ status: "completed" }, async (completed) => ({
      kind: "persisted",
      replyMessageId: completed.replyMessageId,
      clearedCooldownEpoch: null,
      stage: await deps.runInTx((tx) => completedStage(tx, deps, completed)),
    }))
    .with({ status: P.union("failed", "paused", "interrupted") }, async () => ({
      kind: "turn_failed",
    }))
    .with({ status: "open" }, (open) => completeOpenTurn(deps, args, { ...read, turn: open }))
    .exhaustive();
}

async function completeOpenTurn(
  deps: PersistTurnRowsDeps,
  args: PersistTurnRowsArgs,
  read: {
    turn: Extract<Turn, { status: "open" }>;
    inputs: FrozenTurnInputsValue | undefined;
    rows: ReadonlyArray<TurnIterationWithResults>;
  },
): Promise<PersistedTurn> {
  const open = read.turn;
  const { inputs, rows } = read;
  if (inputs === undefined)
    throw new Error(`persistTurn: turn ${args.turnId} has no frozen inputs`);
  if (open.userMessageId === null) {
    throw new Error(`persistTurn: prepared turn ${args.turnId} has no user row`);
  }
  const turnLogger = logger.child({ turnId: args.turnId });
  const replayed = replayTurnEnding(rows, frozenTools(inputs));
  const apology = match(replayed.ending)
    .returnType<string | null>()
    .with({ kind: "degraded", apology: P.string }, ({ apology: text }) => text)
    .with({ kind: "degraded" }, () => {
      throw new Error(`persistTurn: turn ${args.turnId} degraded with no apology written`);
    })
    .with({ kind: P.union("final", "truncated") }, () => null)
    .exhaustive();
  const messages: ReadonlyArray<Message> = [
    ...replayed.kept,
    ...(apology === null
      ? []
      : [{ role: "assistant" as const, content: [{ type: "text" as const, text: apology }] }]),
  ];
  if (messages.length === 0) throw new Error(`persistTurn: turn ${args.turnId} kept no message`);

  const { transcript, historyStart } = await rebuildTurnViewAt(deps, {
    conversationId: open.conversationId,
    userMessageId: open.userMessageId,
    inputs,
    log: turnLogger,
  });
  const requests: LoopRequests = {
    base: transcript.base,
    historyLength: transcript.messages.length,
    sent: replayed.control.sent,
    diverged: replayed.control.diverged,
    violatedAt: firstDivergingRequest(replayed.control.sent, replayed.appended),
  };
  const text = replyText(replayed, apology);
  const media = replyMediaPaths({ kept: messages });

  const completed = await completeTurn(
    {
      runInTx: deps.runInTx,
      turnStore: deps.agentStore,
      transcriptStore: deps.agentStore,
      deliveryStore: deps.transportStore,
      owedEvents: deps.owedEvents,
      relay: deps.relay,
      stageRuns: deps.stageRuns,
    },
    {
      conversationId: open.conversationId,
      turnId: args.turnId,
      deliveries: {
        ownerWorkflowId: open.executionKey,
        rows: planReplyDeliveries(
          args.targets,
          { hasText: text.length > 0, mediaCount: media.length },
          args.streamed,
        ),
      },
      reply: () => {
        const heads = rowHeads(requests, messages, {
          historyStart,
          compacted: inputs.pins.viewRewrite !== null,
        });
        const lastInboundMessageId = open.inboundIds.at(-1);
        if (lastInboundMessageId === undefined) {
          throw new Error(`persistTurn: turn ${args.turnId} has no inbound`);
        }
        return {
          messages: R.zip(messages, heads).map(([message, transcriptHead]) => ({
            ...toStoredMessage(message),
            ...(transcriptHead !== null && { transcriptHead }),
          })),
          profileId: inputs.snapshot.profileId,
          model: inputs.snapshot.model,
          lastInboundMessageId,
          lastMessageInputTokens: replayed.usage.inputTokens,
          lastMessageOutputTokens: replayed.usage.outputTokens,
        };
      },
    },
  );
  return completed.match(
    (outcome) =>
      match(outcome)
        .returnType<PersistedTurn>()
        .with({ kind: "completed" }, ({ replyMessageId, clearedCooldownEpoch, stage }) => {
          // Counted by the attempt that wrote, so a replay counts nothing.
          agentIterations.record(replayed.iterations, {
            model: replayed.model ?? inputs.snapshot.model,
          });
          reportInTurnViolation(requests, requestClass(open.batchSource).site, turnLogger);
          return { kind: "persisted", replyMessageId, clearedCooldownEpoch, stage };
        })
        .with({ kind: "already_completed" }, ({ replyMessageId, stage }) => ({
          kind: "persisted",
          replyMessageId,
          clearedCooldownEpoch: null,
          stage,
        }))
        .exhaustive(),
    (): PersistedTurn => ({ kind: "turn_failed" }),
  );
}
