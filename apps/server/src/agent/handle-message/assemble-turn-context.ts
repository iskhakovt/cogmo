import type { Logger } from "pino";
import type { ContentBlock, Message } from "../../llm/types.js";
import { memoryRecallFailures } from "../../metrics.js";
import { loggableError } from "../../util/loggable-error.js";
import type { LoadedSystemPrompt } from "../conversation/load-system-prompt.js";
import type { CoreMemoryScope } from "../core-memory/scope.js";
import { type AutoRecallMode, recallQueryText, shouldSkipRecall } from "../recall-gate.js";
import type { Service } from "../service.js";
import {
  continuesEpoch,
  type EpochSnapshot,
  historyStart,
  stripThinkingBefore,
} from "../system-prompt-snapshot.js";
import type { HeadVerdict } from "../transcript-head.js";
import {
  renderTurnContext,
  type TurnContextAuthority,
  type UnshownSkillResults,
  withTurnContext,
} from "../turn-context.js";
import type { SubstitutedInbound } from "./inbound-batch.js";
import type { TurnTranscript } from "./load-turn-transcript.js";
import type { TurnView } from "./render-turn-view.js";

export interface AssembleTurnContextArgs {
  /** The conversation's user, who owns the memory bank. */
  userId: string;
  autoRecallMode: AutoRecallMode;
  /** False while recall is known to be down, when auto-recall is skipped (design/liveness.md → Recall). */
  recallAvailable: boolean;
  substitutedMessages: ReadonlyArray<SubstitutedInbound>;
  transcript: TurnTranscript;
  /** The history as sent, before the turn context and the thinking strip. */
  view: TurnView;
  loadedSystemPrompt: LoadedSystemPrompt;
  /** The across-turn head check's verdict on the loaded history. */
  head: HeadVerdict;
  voiceMode: boolean;
  authority: TurnContextAuthority;
  coreMemoryScope: CoreMemoryScope;
  /** The scheduled skills' results the turn tells the agent of. */
  skillResults: UnshownSkillResults;
  timezone: string;
  turnLogger: Logger;
}

export interface AssembledTurnContext {
  /** The history the turn compacts, its own message led by the provisional turn context. */
  messages: Message[];
  /** The turn context compaction counts, an upper bound on the stored one. */
  provisionalTurnContext: string;
  recall: TurnRecall;
  /** When the turn was handled: its user row's `created_at`. */
  handledAt: Date;
  /** The conversation's epoch, when the turn continues it. */
  continuing: EpochSnapshot | null;
}

/** What auto-recall gave the turn. */
export interface TurnRecall {
  /** Every memory it returned. */
  memories: ReadonlyArray<string>;
  /** It failed, or was skipped because recall is down; a turn that asks for no recall isn't. */
  unavailable: boolean;
}

/**
 * Recall memory for the turn and lay out the history it sends, before
 * compaction: the turn's message carries its resolved attachments and a
 * provisional turn context, and the turns before the epoch's opening row lose
 * their thinking blocks.
 */
export async function assembleTurnContext(
  service: Service,
  args: AssembleTurnContextArgs,
): Promise<AssembledTurnContext> {
  const { transcript, loadedSystemPrompt } = args;
  const { history: turnHistory, turn } = transcript;
  const recall = await recallForTurn(service, args);

  // This turn's message, led by a provisional block carrying every
  // recalled memory: compaction counts that upper bound, and
  // `finalizeTurnContext` swaps in the stored, deduplicated block.
  const { messages: history, turnIndex } = args.view;
  const turnRow = history[turnIndex];
  if (turnRow === undefined) {
    throw new Error(`user message ${turn.id} is missing from the turn's history`);
  }
  const handledAt = new Date(turn.createdAt);
  const { channelTypes, coreMemoryChanges } = loadedSystemPrompt;
  // An upper bound on the stored block, which compaction counts: every
  // recalled memory and every core-memory change since the snapshot. The
  // stored block leaves out what earlier turns still in view show.
  const provisionalTurnContext = renderTurnContext({
    handledAt,
    timezone: args.timezone,
    context: {
      recalledMemories: [...recall.memories],
      ...(recall.unavailable && { recallUnavailable: true }),
      voiceMode: args.voiceMode,
      channelTypes,
      authority: args.authority,
      announcedCoreMemoryBlocks: coreMemoryChanges.map(({ profileClass, key, updatedAt }) => ({
        profileClass,
        key,
        updatedAt,
      })),
    },
    coreMemoryUpdates: { scope: args.coreMemoryScope, blocks: coreMemoryChanges },
    skillResults: args.skillResults,
  });

  // The epoch continues unless the configuration, the summary the history
  // starts from or the attachment cutoff changed, or the head check found the
  // history changed; compaction below can still open one. The turns before
  // the epoch's opening row lose their thinking blocks, which are bound to an
  // earlier system prompt or history.
  const loadedStart = historyStart(turnHistory.messageIds, null);
  const continuing =
    args.view.cutoff.kind === "kept" &&
    continuesEpoch(loadedSystemPrompt.snapshot, {
      configDigest: loadedSystemPrompt.configDigest,
      historyStart: loadedStart,
      head: args.head,
    })
      ? loadedSystemPrompt.snapshot
      : null;
  // An opener missing from the history belongs to a concurrent turn's epoch,
  // which opened after everything before this turn.
  const openerIndex =
    continuing === null ? -1 : turnHistory.messageIds.indexOf(continuing.openedBy);
  const messages = stripThinkingBefore(history, openerIndex === -1 ? turnIndex : openerIndex).with(
    turnIndex,
    withTurnContext<ContentBlock>(turnRow, provisionalTurnContext),
  );

  return { messages, provisionalTurnContext, recall, handledAt, continuing };
}

/**
 * Auto-recall: search memory for context relevant to this message, via the
 * scoped service so the profile's `memoryScope` filter applies. Best-effort —
 * a Hindsight failure (server down, malformed query, 4xx from a server-side
 * change we haven't caught up with) must not abort or retry the turn. Degrade
 * to "no memories" and let the conversation proceed; the LLM-driven
 * `memory_recall` tool path still surfaces hard failures to the model.
 *
 * While recall is known to be down the call isn't made: it would spend its
 * retries on every message. Either way it counts once per
 * preparation attempt. `bank_id` is the conversation user, who owns the bank
 * (`buildTurnService`).
 */
async function recallForTurn(
  service: Service,
  args: Pick<
    AssembleTurnContextArgs,
    "userId" | "autoRecallMode" | "recallAvailable" | "substitutedMessages" | "turnLogger"
  >,
): Promise<TurnRecall> {
  const recallQuery = recallQueryText(args.substitutedMessages);
  if (shouldSkipRecall(args.autoRecallMode, recallQuery)) {
    return { memories: [], unavailable: false };
  }
  if (!args.recallAvailable) {
    args.turnLogger.info("auto-recall skipped while memory recall is down");
    memoryRecallFailures.add(1, { bank_id: args.userId });
    return { memories: [], unavailable: true };
  }
  try {
    const { memories } = await service.memory.recall(recallQuery, { maxTokens: 2000 });
    return { memories: memories.map((m) => m.content), unavailable: false };
  } catch (err) {
    args.turnLogger.warn(
      { err: loggableError(err) },
      "auto-recall failed, proceeding without recalled context",
    );
    memoryRecallFailures.add(1, { bank_id: args.userId });
    return { memories: [], unavailable: true };
  }
}
