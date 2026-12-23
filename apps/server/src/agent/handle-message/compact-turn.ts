import type { Logger } from "pino";
import type { Transactor } from "../../db/index.js";
import { resolveLimits } from "../../llm/models.js";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import type { CountTokensParams, Message, ToolDefinition } from "../../llm/types.js";
import { loggableError } from "../../util/loggable-error.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import { renderForkSpan } from "../attachments/render-fork-span.js";
import {
  type CompactionRewrite,
  compactedView,
  compactMessages,
  extractSummaryText,
  rewroteWithoutSummary,
  shouldSkipCounting,
  summarizationRequest,
} from "../context.js";
import { summarizedSpan } from "../conversation/load-turn-history.js";
import { countServerMismatches } from "../server-mismatches.js";
import type { AgentStore } from "../store/index.js";
import type { StoredMessage } from "../stored-content.js";
import type { TranscriptView } from "../transcript.js";
import type { RequestClass } from "./request-class.js";
import type { TurnModel } from "./resolve-turn-model.js";

export interface CompactTurnDeps {
  runInTx: Transactor;
  attachmentReader: AttachmentReader;
  agentStore: Pick<AgentStore, "getLastTokens" | "insertOrRecoverSummary">;
  resolveProvider: LlmProviderResolver;
  /** Runs the turn's `n`th count of its view, from 1. */
  viewCount: (n: number, count: () => Promise<number>) => Promise<number>;
  /**
   * Consulted before the summarization call, with the cutoff of the span it
   * would summarize: false abandons the compaction, with no call, no cut and
   * no further count, and the view comes back unchanged for the caller to
   * discard.
   */
  shouldSummarize: (cutoff: string) => Promise<boolean>;
  /**
   * Whether the caller abandoned the turn's preparation, read once Strategy 2
   * ends: true abandons the compaction as a declined summarization does.
   */
  abandoned: () => boolean;
  /**
   * Whether a caught error is the caller's own stop, which compaction drops
   * without a log; every other error it degrades is logged.
   */
  isStop: (error: unknown) => boolean;
}

export interface CompactTurnArgs {
  conversationId: string;
  turnModel: TurnModel;
  summarizationModel: string;
  /** The system prompt the view is counted with. */
  system: string;
  messages: ReadonlyArray<Message>;
  toolDefs: ToolDefinition[];
  /** The loaded history's message ids, positionally aligned with `messages`. */
  messageIds: ReadonlyArray<string | null>;
  /**
   * The loaded history's stored rows, positionally aligned with
   * `messages`: the summarization fork re-renders its span from them when its
   * route's attachment budget is smaller (a placeholder names a ref's file).
   */
  storedMessages: ReadonlyArray<StoredMessage>;
  /** The attachment cutoff the view renders under. */
  attachmentCutoff: string | null;
  /** The characters this turn adds that no earlier request's usage counted. */
  newContentChars: number;
  /** The site the summarization's server mismatches count under. */
  forkSite: RequestClass["forkSite"];
  turnLogger: Logger;
}

/**
 * What compaction did to the turn's view. `view.kind` says whether it rewrote
 * the view at all; `rewroteView` whether no stored summary reproduces the
 * rewrite. A view only this turn's stored summary rewrote is `rewritten` with
 * `rewroteView` false.
 */
export interface CompactedTurn {
  /** The view as compaction left it: unchanged, or rewritten, which only an epoch opening sends. */
  view: TranscriptView;
  /** The cutoff of the summary this turn stored, which later turns' history starts after. */
  storedCutoff: string | null;
  /**
   * Whether this turn's compaction rewrote the view without a stored summary:
   * Strategy 3 truncated it, or Strategy 2 summarized it and stored nothing.
   * The next turn can't rebuild such a view from rows, so the turn's heads are
   * `compacted` (design/prompt-caching.md → Head check).
   */
  rewroteView: boolean;
  /** What the rewrite kept, its position indexing `messageIds`; null for a view left unchanged. */
  rewrite: CompactionRewrite | null;
  /** The previous reply's token counts, null before the first reply. */
  lastTokens: { inputTokens: number | null; outputTokens: number } | null;
}

/** Context window compaction (design/context-management.md). */
export async function compactTurn(
  deps: CompactTurnDeps,
  args: CompactTurnArgs,
): Promise<CompactedTurn> {
  const { turnModel } = args;
  const { budget } = turnModel;

  const lastTokens =
    (await deps.runInTx((tx) => deps.agentStore.getLastTokens(tx, args.conversationId))) ?? null;
  // The turn context is new input too: recalled memories are in no earlier
  // request's usage.
  const skipBudgetStrategies = shouldSkipCounting(
    lastTokens?.inputTokens ?? null,
    lastTokens?.outputTokens ?? null,
    args.newContentChars,
    turnModel.compaction,
  );

  const summarizer = prefixSummarizer(deps, args);

  // The skip-counting decision flows in as `skipBudgetStrategies`, which
  // spares compactMessages the provider.countTokens round-trip when budget
  // pressure can't matter; a view past the size trigger compacts anyway.
  const compactResult = await compactMessages(
    args.system,
    args.messages,
    args.toolDefs,
    {
      countTokens: viewCounter(deps, turnModel),
      budget,
      policy: turnModel.compaction,
      maxViewBytes: turnModel.maxViewBytes,
      // Refuse a split that buys nothing durable — the shape where the
      // prefix is the previously-stored summary and nothing else.
      canSummarizePrefix: (candidate) => summarizedSpan(args.messageIds, candidate) !== null,
      summarize: summarizer.summarize,
      abandoned: () => summarizer.declined() || deps.abandoned(),
      isStop: deps.isStop,
    },
    skipBudgetStrategies,
  );

  // Persist what Strategy 2 produced so the next turn replays the summary
  // instead of paying for it again. `messagesSummarized` is the split
  // index into the compaction input — nothing before Strategy 2 changes
  // the array, so it indexes `messageIds` directly. It is 0 whenever the
  // strategy no-opped (under budget, or the model returned no text), which
  // is also the guard against storing an empty summary.
  //
  // The compaction view's split index, not the count the row records:
  // `event.messagesSummarized` counts entries, a folded-in previous summary
  // among them, while the column stores `span.messageCount`.
  const splitIdx = compactResult.event?.messagesSummarized ?? 0;
  const span = splitIdx > 0 ? summarizedSpan(args.messageIds, splitIdx) : null;
  const summary = summarizer.outcome();
  const storedCutoff =
    summary !== null && span !== null && !summary.truncated
      ? await persistTurnSummary(deps, {
          conversationId: args.conversationId,
          text: summary.text,
          span,
          summarizationModel: args.summarizationModel,
          turnLogger: args.turnLogger,
        })
      : null;

  return {
    view: compactedView(compactResult),
    storedCutoff,
    rewroteView: rewroteWithoutSummary(compactResult.event, storedCutoff),
    rewrite: compactResult.rewrite ?? null,
    lastTokens,
  };
}

/** Counts the view on the turn's route, numbering each count for the failure it records. */
function viewCounter(
  deps: Pick<CompactTurnDeps, "viewCount">,
  { provider, model }: TurnModel,
): (params: CountTokensParams) => Promise<number> {
  let counts = 0;
  return (params) => {
    counts += 1;
    return deps.viewCount(counts, () => provider.countTokens({ ...params, model }));
  };
}

interface PrefixSummary {
  text: string;
  /**
   * The summarization response stopped at its output cap. The text is still
   * worth using for this turn, but a summary cut mid-sentence must not become
   * the permanent stand-in for a span whose raw messages later turns no longer
   * load — nothing ever re-derives it.
   */
  truncated: boolean;
}

/** Strategy 2's summarize callback, and what it produced. */
function prefixSummarizer(
  deps: Pick<CompactTurnDeps, "resolveProvider" | "attachmentReader" | "shouldSummarize">,
  args: Pick<
    CompactTurnArgs,
    | "turnModel"
    | "summarizationModel"
    | "toolDefs"
    | "forkSite"
    | "turnLogger"
    | "storedMessages"
    | "messageIds"
    | "attachmentCutoff"
  >,
): {
  summarize: (system: string, msgs: Message[]) => Promise<string>;
  outcome: () => PrefixSummary | null;
  /** Whether `shouldSummarize` declined the call. */
  declined: () => boolean;
} {
  const { turnModel, summarizationModel, turnLogger } = args;
  let outcome: PrefixSummary | null = null;
  let declined = false;
  const summarize = async (system: string, msgs: Message[]): Promise<string> => {
    const span = summarizedSpan(args.messageIds, msgs.length);
    if (span !== null && !(await deps.shouldSummarize(span.cutoff))) {
      declined = true;
      return "";
    }
    // Resolved lazily, so a misconfigured `summarizationModel` (missing
    // routing row, missing secret) fails only a turn that summarizes.
    // The resolved limits are kept too: the cap below has to respect this
    // model's own output ceiling, and the main model's row overrides don't
    // describe it.
    const resolvedSummarization =
      summarizationModel === turnModel.model
        ? null
        : await deps.resolveProvider(summarizationModel);
    const summarizationProvider = resolvedSummarization?.provider ?? turnModel.provider;
    const summarizationLimits = resolvedSummarization
      ? resolveLimits(summarizationModel, resolvedSummarization.limits)
      : turnModel.limits;
    const forkSpan = await renderForkSpan(deps.attachmentReader, {
      messages: args.storedMessages.slice(0, msgs.length),
      messageIds: args.messageIds.slice(0, msgs.length),
      cutoff: args.attachmentCutoff,
      limits: summarizationProvider.attachmentLimits(summarizationLimits.contextWindow),
      sent: msgs,
    });
    // The prompt and tools the view is counted with, which the turn sends.
    const response = await summarizationProvider.chat(
      summarizationRequest({
        model: summarizationModel,
        limits: summarizationLimits,
        system,
        tools: args.toolDefs,
        messages: forkSpan,
      }),
    );
    // No later request replays a fork, so it changes no head.
    countServerMismatches(response.inputTransformations ?? [], args.forkSite);
    const text = extractSummaryText(response.content);
    if (response.stopReason === "max_tokens") {
      turnLogger.warn(
        { summaryChars: text.length },
        "summarization hit its output cap; using the text for this turn but not storing it",
      );
    }
    outcome = { text, truncated: response.stopReason === "max_tokens" };
    return text;
  };
  return { summarize, outcome: () => outcome, declined: () => declined };
}

/**
 * Store the turn's summary; returns its cutoff, or null when the write failed.
 *
 * The (conversation, cutoff) unique makes the write idempotent: a preparation
 * retried after a crash past the commit recovers the existing row rather than
 * appending a second one.
 *
 * Caching a summary is not worth the turn: a failed write costs a span that
 * would simply be re-summarized next turn, so it degrades here.
 */
async function persistTurnSummary(
  deps: Pick<CompactTurnDeps, "runInTx" | "agentStore" | "isStop">,
  args: {
    conversationId: string;
    text: string;
    span: { cutoff: string; messageCount: number };
    summarizationModel: string;
    turnLogger: Logger;
  },
): Promise<string | null> {
  const { span, turnLogger } = args;
  try {
    const { kind, row } = await deps.runInTx((tx) =>
      deps.agentStore.insertOrRecoverSummary(tx, {
        conversationId: args.conversationId,
        summary: args.text,
        throughMessageId: span.cutoff,
        // The real messages replaced, not the compaction-view entries:
        // the column is an audit trail, and counting a folded-in
        // previous summary as content would overstate every
        // re-compaction by one.
        messagesSummarized: span.messageCount,
        model: args.summarizationModel,
        source: "turn",
      }),
    );
    if (kind === "recovered") {
      // A concurrent `/compact` stored this span first and the conflict
      // arm kept its text. This turn answers from the summary it just
      // computed while every later turn replays the other one — the
      // same signal `compactConversation` reports as `nothing_new`,
      // which here is only worth a log.
      turnLogger.info(
        { summaryId: row.id },
        "summary for this span was already stored; keeping the stored text",
      );
    }
    return span.cutoff;
  } catch (err) {
    // The caller's guard refused the write: no failure to report.
    if (!deps.isStop(err)) {
      turnLogger.warn(
        { err: loggableError(err) },
        "failed to persist conversation summary, continuing the turn",
      );
    }
    return null;
  }
}
