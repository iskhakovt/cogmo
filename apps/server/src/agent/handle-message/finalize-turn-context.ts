import type { Logger } from "pino";
import { match, P } from "ts-pattern";
import type { ToolDefinition } from "../../llm/types.js";
import { promptPrefixViolations } from "../../metrics.js";
import type { LoadedSystemPrompt } from "../conversation/load-system-prompt.js";
import { openSystemPromptEpoch } from "../conversation/open-system-prompt-epoch.js";
import type { SystemPromptDeps } from "../conversation/render-system-prompt.js";
import { type StoreTurnContextDeps, storeTurnContext } from "../conversation/store-turn-context.js";
import type { CoreMemoryScope } from "../core-memory/scope.js";
import {
  type EpochSnapshot,
  epochReason,
  historyStart,
  stripThinkingBefore,
  unannounced,
} from "../system-prompt-snapshot.js";
import { openTranscript, type Transcript, type TranscriptView } from "../transcript.js";
import type { HeadVerdict } from "../transcript-head.js";
import {
  announcedInView,
  findTurnContext,
  newMemories,
  replaceTurnContext,
  shownMemories,
  type TurnContextAuthority,
  type UnshownSkillResults,
} from "../turn-context.js";
import type { TurnRecall } from "./assemble-turn-context.js";
import type { TurnSystemPromptArgs } from "./freeze-turn-inputs.js";
import type { TurnTranscript } from "./load-turn-transcript.js";
import type { TurnView } from "./render-turn-view.js";

export interface FinalizeTurnContextArgs {
  /** The compacted view, the turn's message led by its provisional turn context. */
  compacted: TranscriptView;
  provisionalTurnContext: string;
  /** The rows the turn loaded. */
  transcript: TurnTranscript;
  /** The history as sent, and the attachment cutoff an epoch the turn opens stores. */
  view: TurnView;
  /** The conversation's epoch, when the turn continued it before compaction. */
  continuing: EpochSnapshot | null;
  /** The cutoff of the summary compaction stored, if it stored one. */
  storedCutoff: string | null;
  /** Whether compaction rewrote the view without storing a summary. */
  rewroteView: boolean;
  loadedSystemPrompt: LoadedSystemPrompt;
  /** The across-turn head check's verdict on the loaded history. */
  head: HeadVerdict;
  /** The frozen tool definitions every request of the turn sends. */
  toolDefs: ReadonlyArray<ToolDefinition>;
  systemPromptArgs: TurnSystemPromptArgs;
  recall: TurnRecall;
  handledAt: Date;
  voiceMode: boolean;
  authority: TurnContextAuthority;
  coreMemoryScope: CoreMemoryScope;
  /** The results the provisional turn context told of. */
  skillResults: UnshownSkillResults;
  timezone: string;
  turnLogger: Logger;
}

export interface FinalizedTurnContext {
  /** The epoch the turn sends: the one it continued, or the one it opened. */
  epoch: EpochSnapshot;
  /**
   * The transcript the loop sends: the epoch's system prompt and the frozen
   * tools ahead of the history, the turn's message led by its stored turn
   * context.
   */
  transcript: Transcript;
}

/**
 * Settle the epoch the turn sends and its stored turn context, over the
 * compacted view, and open the turn's transcript on them. An epoch opened on a
 * violated head check counts `cogmo.prompt.prefix_violations{site: "turn"}`
 * and warns, once: only the attempt whose insert stored the snapshot does.
 */
export async function finalizeTurnContext(
  deps: SystemPromptDeps & StoreTurnContextDeps,
  args: FinalizeTurnContextArgs,
): Promise<FinalizedTurnContext> {
  const { transcript, continuing } = args;
  const { history: turnHistory, turn } = transcript;
  const { compacted } = args;
  const turnPosition = findTurnContext(compacted.messages, args.provisionalTurnContext);
  if (turnPosition === -1) throw new Error("compaction dropped the turn's own message");

  // A summary this turn stored moves the history's start, and a view
  // compaction rewrote without one is no longer the rows' render, so either
  // way the turn opens an epoch on the prefix compaction already rewrote. An
  // opening turn strips every thinking block before its own message.
  const epochStart = historyStart(turnHistory.messageIds, args.storedCutoff);
  const epoch =
    continuing !== null && continuing.historyStart === epochStart && !args.rewroteView
      ? continuing
      : await openEpoch(deps, args, epochStart);
  const opensEpoch = epoch.openedBy === turn.id;
  const historyMessages = opensEpoch
    ? stripThinkingBefore(compacted.messages, turnPosition)
    : compacted.messages;

  // Deduplicated after compaction: before it, a memory whose only earlier
  // copy compaction then removes would be dropped. An opening turn's snapshot
  // shows core memory as it is, so it announces nothing.
  const earlierInView = historyMessages.toSpliced(turnPosition, 1);
  const sentHistory = {
    messages: args.view.messages,
    turnContexts: turnHistory.turnContexts,
  };
  const announced = opensEpoch
    ? []
    : unannounced(
        args.loadedSystemPrompt.coreMemoryChanges,
        announcedInView(earlierInView, sentHistory),
      );
  const renderedTurnContext = await storeTurnContext(
    { runInTx: deps.runInTx, agentStore: deps.agentStore },
    {
      messageId: turn.id,
      handledAt: args.handledAt,
      timezone: args.timezone,
      context: {
        recalledMemories: newMemories(
          args.recall.memories,
          shownMemories(earlierInView, sentHistory),
        ),
        voiceMode: args.voiceMode,
        channelTypes: args.loadedSystemPrompt.channelTypes,
        authority: args.authority,
        ...(args.recall.unavailable && { recallUnavailable: true }),
      },
      coreMemoryUpdates: { scope: args.coreMemoryScope, blocks: announced },
      skillResults: args.skillResults,
    },
  );

  return {
    epoch,
    transcript: openTranscript(
      { system: epoch.rendered, tools: args.toolDefs, epoch: opensEpoch ? "opened" : "continued" },
      {
        ...compacted,
        messages: replaceTurnContext(historyMessages, turnPosition, renderedTurnContext),
      },
      args.turnLogger,
    ),
  };
}

/** Open an epoch over the compacted view, reporting the head check that called for it. */
async function openEpoch(
  deps: SystemPromptDeps,
  args: FinalizeTurnContextArgs,
  epochStart: string,
): Promise<EpochSnapshot> {
  const { loadedSystemPrompt, transcript, view, head } = args;
  const opened = await openSystemPromptEpoch(deps, {
    ...args.systemPromptArgs,
    openedBy: transcript.turn.id,
    historyStart: epochStart,
    attachmentCutoff: view.cutoff.cutoff,
    reason: epochReason(loadedSystemPrompt.snapshot, {
      configDigest: loadedSystemPrompt.configDigest,
      loadedStart: historyStart(transcript.history.messageIds, null),
      epochStart,
      compacted: args.rewroteView,
      cutoff: view.cutoff,
      head,
    }),
  });
  reportViolation(opened.kind, head, args.turnLogger);
  return opened.epoch;
}

/**
 * Count and log a violated head check when this attempt stored the epoch; a
 * recovered snapshot was reported by the attempt that stored it, and any other
 * verdict reports nothing.
 */
function reportViolation(opened: "new" | "recovered", head: HeadVerdict, turnLogger: Logger): void {
  match({ opened, head })
    .with({ opened: "new", head: { kind: "violated" } }, ({ head: { firstDiverging } }) => {
      promptPrefixViolations.add(1, { site: "turn" });
      turnLogger.warn(
        { site: "turn", firstDivergingMessageId: firstDiverging },
        "the turn's history no longer has a stored transcript head; opened an epoch",
      );
    })
    .with(
      { opened: "recovered" },
      { head: { kind: P.union("skipped", "matched", "explained") } },
      () => undefined,
    )
    .exhaustive();
}
