import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { agentIterations } from "../../metrics.js";
import type { AgentStore } from "../store/index.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { TurnIterationWithResults } from "../store/turn-iterations.js";
import type { Turn } from "../store/turns.js";
import { toStoredMessage } from "../stored-content.js";
import { type LoopRequests, rowHeads } from "../transcript-head.js";
import { type CompleteTurnDeps, completeTurn } from "../turn/complete-turn.js";
import { type RebuildTurnViewDeps, rebuildTurnViewAt } from "./rebuild-turn-view.js";
import { frozenTools, replayTurnEnding, replyMediaPaths, replyText } from "./replay-turn-ending.js";
import { planReplyDeliveries, type ReplyTargetParts } from "./reply-deliveries.js";

export interface PersistTurnRowsDeps
  extends Omit<RebuildTurnViewDeps, "agentStore" | "transportStore"> {
  agentStore: RebuildTurnViewDeps["agentStore"] &
    CompleteTurnDeps["turnStore"] &
    CompleteTurnDeps["transcriptStore"] &
    Pick<AgentStore, "getTurnInputs" | "listTurnIterations">;
  transportStore: RebuildTurnViewDeps["transportStore"] & CompleteTurnDeps["deliveryStore"];
  owedEvents: CompleteTurnDeps["owedEvents"];
  relay: CompleteTurnDeps["relay"];
}

export interface PersistTurnRowsArgs {
  turnId: string;
  /** `resolveReplyTargets`'s result. */
  targets: ReadonlyArray<ReplyTargetParts>;
  /** `finishStream(complete)`'s result: the sessions whose stream carried the reply. */
  streamedSessionIds: ReadonlyArray<string>;
}

/**
 * Complete's outcome. `persisted` names the reply row; `clearedCooldownEpoch`
 * is the cooldown epoch this call cleared, null on a replay of a committed
 * Complete, whose attempt cleared it. `turn_failed`: the turn failed first,
 * and nothing was written.
 */
export type PersistedTurn =
  | { kind: "persisted"; replyMessageId: string; clearedCooldownEpoch: string | null }
  | { kind: "turn_failed" };

/**
 * The turn's Complete (design/turn-workflow.md → Activities, → States; design/
 * turn-batching.md → States): the messages its loop kept, rebuilt from its
 * iterations and tool results under its frozen inputs, a degraded ending's
 * apology after them, each assistant row with its transcript head; the turn
 * `completed` with its inbounds `answered`; a `reply_deliveries` row per
 * target and part; the probed cooldown cleared where it is still the epoch
 * the turn probed; and the settlement wake owed, in one transaction behind
 * the conversation write ({@link completeTurn}).
 *
 * The guard is the turn's status under the conversation lock, which a
 * failure takes too: an `open` turn completes, a `completed` one returns its
 * reply and writes nothing, a `failed` one returns `turn_failed` and writes
 * nothing. A stale attempt after a failure therefore writes no reply.
 *
 * A `text` row is `streamed` for a session in `streamedSessionIds`, `owed`
 * when the session is not and the reply has text or media, and `skipped`
 * (`no_text`) otherwise; a `voice` row is `owed` when the reply has text.
 *
 * @public `turnWorkflow`'s `persistTurn` activity, build step 5.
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
  return match(read.turn)
    .returnType<Promise<PersistedTurn>>()
    .with({ status: "completed" }, async ({ replyMessageId }) => ({
      kind: "persisted",
      replyMessageId,
      clearedCooldownEpoch: null,
    }))
    .with({ status: "failed" }, async () => ({ kind: "turn_failed" }))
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
    // No in-turn head check runs here: a head's status follows the reported transformations and the rewrite.
    violatedAt: null,
  };
  const text = replyText(replayed, apology);
  const media = replyMediaPaths({ kept: messages });
  const streamed = new Set(args.streamedSessionIds);

  const completed = await completeTurn(
    {
      runInTx: deps.runInTx,
      turnStore: deps.agentStore,
      transcriptStore: deps.agentStore,
      deliveryStore: deps.transportStore,
      owedEvents: deps.owedEvents,
      relay: deps.relay,
    },
    {
      conversationId: open.conversationId,
      turnId: args.turnId,
      deliveries: {
        ownerWorkflowId: open.executionKey,
        rows: planReplyDeliveries(args.targets, text.length > 0, (sessionId) => {
          const covered = streamed.has(sessionId);
          return { covered, owesMedia: !covered && media.length > 0 };
        }),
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
        .with({ kind: "completed" }, ({ replyMessageId, clearedCooldownEpoch }) => {
          // Counted by the attempt that wrote, so a replay counts nothing.
          agentIterations.record(replayed.iterations, {
            model: replayed.model ?? inputs.snapshot.model,
          });
          return { kind: "persisted", replyMessageId, clearedCooldownEpoch };
        })
        .with({ kind: "already_completed" }, ({ replyMessageId }) => ({
          kind: "persisted",
          replyMessageId,
          clearedCooldownEpoch: null,
        }))
        .exhaustive(),
    (): PersistedTurn => ({ kind: "turn_failed" }),
  );
}
