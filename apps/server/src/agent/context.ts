/**
 * Context window management — ephemeral compaction pipeline.
 *
 * Three strategies applied gentlest-first, at the thresholds of a
 * {@link CompactionPolicy}:
 * 1. Clear old tool results (60% of the compaction budget) — an edit intent
 *    every request carries, which the adapter applies
 * 2. Summarize conversation prefix (80% of the compaction budget)
 * 3. Truncate oldest messages (95% of budget)
 *
 * See design/context-management.md for full design.
 */

import * as R from "remeda";
import { isTurnRowContent } from "../llm/content.js";
import { computeBudget, type ModelLimits } from "../llm/models.js";
import type {
  ChatParams,
  ContentBlock,
  CountTokensParams,
  HarnessTag,
  Message,
  ToolDefinition,
  ToolResultClearing,
} from "../llm/types.js";
import { logger } from "../logger.js";
import { loggableError } from "../util/loggable-error.js";
import { validateHistory } from "./history-invariants.js";
import type { TranscriptView } from "./transcript.js";

// --- Public interface ---

export interface ContextManagerDeps {
  /**
   * Count tokens for the given request parameters, after the clearing they ask
   * for. Compaction tells counts apart only up to the budget, so it asks for
   * none past it (`countUpTo`).
   */
  countTokens: (params: CountTokensParams) => Promise<number>;
  /** Maximum input tokens before rejection (contextWindow - maxOutputTokens - safetyBuffer). */
  budget: number;
  /**
   * The most a view's canonical JSON may weigh, in bytes (`MAX_VIEW_BYTES`).
   * A view past 80% of it summarizes, then takes the first of
   * {@link truncations} within 80%, else the first within the cap. It goes as
   * it is when no cut would fit it better: it is within the cap and its
   * smallest cut is still past 80%, or its smallest cut is past the cap too.
   */
  maxViewBytes: number;
  /** Where each strategy fires; every count carries its Strategy 1 intent. */
  policy: CompactionPolicy;
  /**
   * Make a summarization LLM call. Receives system prompt + messages to summarize.
   *
   * Contract: called **at most once** per `compactMessages` invocation. Callers
   * (notably `handle-message`) rely on this to wrap the call in a single Inngest
   * step with a fixed step ID (`summarize-prefix-outcome`). If a future strategy ever
   * needs segmented summarization, this contract — and the hardcoded step ID at
   * the call site — must change in lockstep.
   */
  summarize?: (system: string, messages: Message[]) => Promise<string>;
  /**
   * Veto on summarizing a prefix of `splitIdx` entries, consulted after the
   * split is chosen and before the LLM call.
   *
   * Exists because worth is not a property of the prefix's shape. A one-entry
   * prefix holding a 500K-token message is the best case for Strategy 2; a
   * one-entry prefix holding a previously-stored summary is the worst, buying a
   * summary of a summary that advances no cutoff and gets discarded. Only a
   * caller holding the message ids can tell those apart, so `handle-message`
   * gates on whether the span has a durable cutoff. Omitted means no veto.
   *
   * `splitIdx` indexes the array the caller passed in, which holds because
   * nothing before summarization changes it: Strategy 1 is an intent on the
   * request. A future pre-summarize strategy that drops or merges entries has
   * to hand the split back instead.
   */
  canSummarizePrefix?: (splitIdx: number) => boolean;
  /**
   * Whether the caller abandoned this compaction, read once Strategy 2 ends,
   * whether it summarized, declined or failed: true returns the input
   * unchanged, with no cut and no further count. The view is the caller's to
   * discard. Omitted means never.
   */
  abandoned?: () => boolean;
  /**
   * Whether an error Strategy 2 caught is the caller's own stop, which it
   * drops without a log; every other error is logged. Omitted means none is.
   */
  isStop?: (error: unknown) => boolean;
}

/**
 * A compaction that rewrote the view. Counts are after Strategy 1's clearing,
 * `null` where the view was too large in bytes to count, and, past the budget,
 * a figure past it where the adapter counts locally.
 */
export interface CompactionEvent {
  strategies: ("summarize" | "truncate")[];
  tokensBefore: number | null;
  tokensAfter: number | null;
  /** The view's raw size before compaction, which the size trigger compares. */
  requestBytesBefore: number;
  messagesSummarized: number;
}

export interface CompactResult {
  messages: Message[];
  didCompact: boolean;
  event?: CompactionEvent;
  /** What a rewrite kept; present exactly when `didCompact`. */
  rewrite?: CompactionRewrite;
}

/**
 * What a rewritten view holds besides the input's messages it keeps
 * verbatim, `messages[keptFrom …]`, the input's last message among them. The
 * view leads with `summary`, Strategy 2's text, when it has one: a truncation
 * after a summary drops it. A view without one leads with
 * {@link truncationMarker} exactly when its first kept message is not a user
 * message.
 */
export interface CompactionRewrite {
  summary: string | null;
  /** A position in the messages `compactMessages` was given. */
  keptFrom: number;
}

/**
 * Whether a compaction rewrote the view in a way no stored summary
 * reproduces: Strategy 3 truncated it, or Strategy 2 summarized it and
 * `storedCutoff` is null because the summary wasn't stored (cut at its output
 * cap, no span to cover, or the write failed). The next turn can't rebuild
 * such a view from rows (design/prompt-caching.md → Head check).
 */
export function rewroteWithoutSummary(
  event: CompactionEvent | undefined,
  storedCutoff: string | null,
): boolean {
  const strategies = event?.strategies ?? [];
  return (
    strategies.includes("truncate") || (strategies.includes("summarize") && storedCutoff === null)
  );
}

/**
 * The view a compaction leaves: unchanged, or rewritten by Strategy 2 or 3,
 * which only an epoch opening sends (design/prompt-caching.md → Transcript
 * type).
 */
export function compactedView(result: CompactResult): TranscriptView {
  return result.didCompact
    ? { kind: "rewritten", messages: result.messages }
    : { kind: "unchanged", messages: result.messages };
}

const CLEAR_THRESHOLD = 0.6;
const SUMMARIZE_THRESHOLD = 0.8;
const TRUNCATE_THRESHOLD = 0.95;
const SKIP_COUNTING_THRESHOLD = 0.5;

/** The share of the request cap past which a view summarizes, then truncates, on size. */
const SIZE_TRIGGER = 0.8;

/**
 * The largest budget clearing, summarization and the skip-counting fast path
 * take fractions of. Truncation and the counts keep the full budget, the
 * window's hard limit (design/context-management.md → Compaction ceiling).
 */
const COMPACTION_CEILING = 450_000;

/** Tool results Strategy 1 leaves in place, newest first. */
const DEFAULT_KEEP_TOOL_RESULTS = 5;

/**
 * The least a clearing must free, as a fraction of a turn's compaction budget
 * or a fork's budget. On a turn that is half the room between the clearing and
 * summarization thresholds, since a clearing writes the cache again from the
 * first result it clears (see design/context-management.md → Strategy 1).
 */
const CLEAR_AT_LEAST = 0.1;

/**
 * Where a turn's compaction fires, in input tokens. `freeze-model-limits`
 * memoizes it with the limits, so a run keeps its token thresholds across a
 * deploy that moves them (design/crash-recovery.md → Turn inputs are frozen).
 */
export interface CompactionPolicy {
  /**
   * Strategy 1's edit intent, on the turn's counts, iterations and
   * degraded-reply synthesis: once the prompt passes the trigger, clear every
   * tool result but the last five, provided they free the minimum.
   */
  clearToolResults: ToolResultClearing;
  /** Strategy 2 summarizes a prompt counted past this. */
  summarizeAboveTokens: number;
  /** Strategy 3 truncates a prompt counted past this. */
  truncateAboveTokens: number;
  /** {@link shouldSkipCounting} skips the count for an estimate under this. */
  skipCountingBelowTokens: number;
}

/**
 * The policy for a turn with `budget` input tokens: clearing, summarization
 * and skip-counting at fractions of the compaction budget,
 * `min(budget, 450K)`, and truncation at 95% of the budget. The thresholds a
 * count is compared with round so an integer count compares as it would with
 * the fraction: down for `>`, up for `<`.
 */
export function compactionPolicy(budget: number): CompactionPolicy {
  const compactionBudget = Math.min(budget, COMPACTION_CEILING);
  return {
    clearToolResults: {
      triggerTokens: Math.floor(compactionBudget * CLEAR_THRESHOLD),
      keep: DEFAULT_KEEP_TOOL_RESULTS,
      clearAtLeastTokens: Math.floor(compactionBudget * CLEAR_AT_LEAST),
    },
    summarizeAboveTokens: Math.floor(compactionBudget * SUMMARIZE_THRESHOLD),
    truncateAboveTokens: Math.floor(budget * TRUNCATE_THRESHOLD),
    skipCountingBelowTokens: Math.ceil(compactionBudget * SKIP_COUNTING_THRESHOLD),
  };
}

/**
 * The policy for a `freeze-model-limits` memo that carries none: every
 * fraction of the full budget, written out at the values the build that wrote
 * such memos used, so a change to the constants above leaves its runs alone.
 */
export function uncappedCompactionPolicy(budget: number): CompactionPolicy {
  return {
    clearToolResults: {
      triggerTokens: Math.floor(budget * 0.6),
      keep: 5,
      clearAtLeastTokens: Math.floor(budget * 0.1),
    },
    summarizeAboveTokens: Math.floor(budget * 0.8),
    truncateAboveTokens: Math.floor(budget * 0.95),
    skipCountingBelowTokens: Math.ceil(budget * 0.5),
  };
}

/**
 * Strategy 1's edit intent for a summarization fork with `budget` input
 * tokens: it clears only once the prompt passes the budget, so a prefix that
 * fits is summarized from the full tool results. It keeps what a turn's
 * {@link CompactionPolicy} keeps, and clears only when the results it would
 * clear hold at least a tenth of the fork's budget
 * (design/context-management.md → Strategy 2 → Cleared results in the fork).
 */
function summarizationClearing(budget: number): ToolResultClearing {
  return {
    triggerTokens: budget,
    keep: DEFAULT_KEEP_TOOL_RESULTS,
    clearAtLeastTokens: Math.floor(budget * CLEAR_AT_LEAST),
  };
}

/**
 * Messages kept verbatim after the summarized prefix. Exported because the
 * manual `/compact` driver forces the same split the 80%-budget strategy would
 * have chosen, and a divergence there would make a manual compaction and an
 * automatic one cover different spans of the same conversation.
 */
export const DEFAULT_KEEP_TURNS = 6;

export const SUMMARIZATION_PROMPT = `Summarize the conversation below. You MUST preserve:
1. All user decisions and stated preferences
2. Active tasks, their status, and any blockers
3. Exact file paths, URLs, and identifiers referenced
4. Verbatim quotes of user instructions or corrections
5. Errors encountered and their resolutions
6. Any facts not already captured in the system prompt or core memory

Focus on what the assistant needs to continue the conversation.
Be specific — preserve names, paths, and values, not abstractions.`;

/**
 * The summarization request every compaction path sends: a chat or stage
 * turn's Strategy 2 and the manual `/compact` driver. Shared so the fork's
 * shape cannot drift between them (design/context-management.md → Strategy 2
 * → Fork shape). It sends the `system` and `tools` the turn sends with
 * `toolChoice: "none"`, so the thinking blocks the prefix replays stay valid,
 * appends its instruction as a user message, and carries the summarization
 * model's own Strategy 1 intent, triggered at the fork's budget: the model's
 * budget with the request's output cap in place of the model's.
 *
 * The prefix is repaired first, through the same `validateHistory` the turn's
 * transcript applies once, when it opens — so the summarizer reads the shape
 * the model reads. That is also why a repair here cannot lose anything: a
 * stray `tool_result` dropped from the prefix was already dropped from every
 * LLM payload by `openTranscript`, and the row itself stays in `messages` for
 * the Observer. The transcript opens downstream of compaction, so a
 * summarization request is the one LLM call in a turn built from raw history
 * — and a split can land right after an assistant `tool_use` that history
 * never answered, which Anthropic rejects outright. Unrepaired, that 400 is
 * permanent for the conversation: the manual path surfaces it as
 * `compaction_failed` on every attempt, and the turn-time path swallows it
 * into a wasted billable call plus a silent drop to truncation on every turn
 * above the threshold.
 *
 * The cap leaves room for reasoning as well as the summary, bounded by what
 * this model accepts — asking above its ceiling is a 400 of a different kind.
 */
export function summarizationRequest(params: {
  model: string;
  /** The summarization model's limits, which its output cap and its intent derive from. */
  limits: ModelLimits;
  system: string;
  /** The tool definitions the turn sends; none outside a turn. */
  tools: ReadonlyArray<ToolDefinition>;
  messages: ReadonlyArray<Message>;
}): ChatParams {
  const { messages: repaired, repairs } = validateHistory(params.messages);
  if (repairs.length > 0) {
    // `validateHistory` leaves telemetry to its caller, and `openTranscript`
    // logs a turn's repairs. `/compact` never opens a transcript, so without
    // this a manually-compacted conversation repairs its orphans silently —
    // and folds them into a summary that is never re-derived.
    logger.warn({ repairCount: repairs.length, repairs }, "repaired summarization prefix");
  }
  const maxTokens = Math.min(16_000, params.limits.maxOutputTokens);
  return {
    model: params.model,
    system: params.system,
    messages: [...repaired, { role: "user", content: SUMMARIZATION_PROMPT }],
    tools: [...params.tools],
    toolChoice: "none",
    maxTokens,
    clearToolResults: summarizationClearing(
      computeBudget({ ...params.limits, maxOutputTokens: maxTokens }),
    ),
  };
}

/**
 * Concatenate the text blocks of a summarization response. Non-text blocks
 * (thinking, and anything a future model emits alongside prose) are dropped —
 * only the prose stands in for the conversation.
 *
 * Joined on a paragraph break. Blocks in a non-streaming response are discrete
 * units rather than fragments of one, so that is the seam that cannot corrupt
 * the text — and this text is stored and replayed rather than recomputed, so a
 * fused sentence would be permanent. One block is the expected case
 * (`fromOpenAIMessage` emits at most one; Anthropic returns several only when
 * they are interleaved with `tool_use`, which a summarization request's
 * `toolChoice: "none"` rules out), which is why more than one is worth a log
 * line.
 */
export function extractSummaryText(content: ReadonlyArray<ContentBlock>): string {
  const text = content.filter((b) => b.type === "text");
  if (text.length > 1) {
    // The request forbids tool calls, so more than one block means an
    // assumption in the docblock above has moved.
    logger.warn(
      { blocks: text.length },
      "summarization returned multiple text blocks; joined on a paragraph break",
    );
  }
  return text.map((b) => b.text).join("\n\n");
}

/**
 * Render a summary as the single user message that stands in for the span it
 * replaces. One definition serves both the in-memory pipeline and the durable
 * replay of a persisted summary, so a stored summary re-enters the context in
 * exactly the shape the model saw when it was produced.
 */
export function formatSummaryMessage(summary: string): { role: "user"; content: string } {
  return { role: "user", content: `[Previous conversation summary]\n\n${summary}` };
}

/**
 * Run the compaction pipeline on conversation messages. Returns the
 * (possibly compacted) messages and metadata about what was applied.
 *
 * Every count carries Strategy 1's intent, so each is the prompt after
 * clearing, and the view comes back unchanged unless Strategy 2 or 3 rewrote
 * it. Both fire on budget pressure: callers that know the turn is comfortably
 * under budget (via `shouldSkipCounting`) skip the `countTokens` round-trip by
 * passing `skipBudgetStrategies`.
 *
 * They also fire on size, since the server clears only after the bytes
 * arrive (design/context-management.md → Strategy 2 → Size trigger): a view
 * past 80% of `maxViewBytes` summarizes on any path without a count, since
 * counting it sends it, then takes the first of {@link truncations} within
 * 80%, else the first within the cap. A view goes as it is, counted, when
 * its smallest cut is past 80% and it fits the cap, since its bytes are in the
 * tail and cutting would only drop history it fits with; or when its smallest
 * cut is past the cap too, since no cut fits a 20 MB route and a 32 MB one
 * takes the view whole. A view past the cap logs a warning as it goes.
 */
export async function compactMessages(
  system: string,
  messages: ReadonlyArray<Message>,
  tools: ToolDefinition[] | undefined,
  deps: ContextManagerDeps,
  skipBudgetStrategies: boolean,
): Promise<CompactResult> {
  const { countTokens, budget, summarize, policy, maxViewBytes } = deps;
  const threshold = Math.floor(maxViewBytes * SIZE_TRIGGER);
  const bytes = (msgs: ReadonlyArray<Message>): number => requestBytes(system, msgs, tools);
  // Whether the view's size needs compaction: past the threshold, with a cut
  // that fits the cap, unless the view fits it too and no cut gets it under
  // the threshold anyway.
  const oversized = (msgs: ReadonlyArray<Message>): boolean => {
    const size = bytes(msgs);
    if (size <= threshold) return false;
    const smallest = bytes(R.last(truncations(msgs)));
    return smallest <= maxViewBytes && (size > maxViewBytes || smallest <= threshold);
  };
  // A view past the cap here is one no cut fits.
  const sent = (compacted: CompactResult): CompactResult => {
    const size = bytes(compacted.messages);
    if (size > maxViewBytes) {
      logger.warn(
        { requestBytes: size, maxViewBytes },
        "sending a view past the request cap: no cut fits it",
      );
    }
    return compacted;
  };
  if (skipBudgetStrategies && !oversized(messages)) {
    return sent({ messages: [...messages], didCompact: false });
  }

  const strategies: CompactionEvent["strategies"] = [];
  let result = [...messages];
  let messagesSummarized = 0;
  let rewrite: CompactionRewrite = { summary: null, keptFrom: 0 };
  const requestBytesBefore = bytes(result);

  const count = (msgs: Message[]): Promise<number | null> =>
    oversized(msgs)
      ? Promise.resolve(null)
      : countTokens({
          model: "",
          system,
          messages: msgs,
          clearToolResults: policy.clearToolResults,
          countUpTo: budget,
          ...(tools && { tools }),
        });

  let tokens = await count(result);
  const tokensBefore = tokens;

  // Strategy 2: Summarize conversation prefix past the policy's threshold or 80% of the request cap
  if ((tokens === null || tokens > policy.summarizeAboveTokens) && summarize) {
    try {
      const summarized = await summarizePrefix(
        result,
        system,
        summarize,
        DEFAULT_KEEP_TURNS,
        deps.canSummarizePrefix,
        deps.abandoned,
      );
      if (summarized.summarizedCount > 0) {
        result = summarized.messages;
        messagesSummarized = summarized.summarizedCount;
        rewrite = { summary: summarized.summary, keptFrom: summarized.summarizedCount };
        strategies.push("summarize");
        tokens = await count(result);
      }
    } catch (err) {
      if (!deps.isStop?.(err)) {
        logger.warn(
          { err: loggableError(err) },
          "summarization failed, falling through to truncation",
        );
      }
    }
    if (deps.abandoned?.()) return { messages: [...messages], didCompact: false };
  }

  // Strategy 3: on size, the first cut within the threshold, else the first
  // within the cap; past the policy's threshold, one cut
  const cuts = truncationCuts(result);
  const cut = oversized(result)
    ? (cuts.find((view) => bytes(view.messages) <= threshold) ??
      cuts.find((view) => bytes(view.messages) <= maxViewBytes))
    : tokens !== null && tokens > policy.truncateAboveTokens
      ? cuts[1]
      : undefined;
  if (cut !== undefined && cut !== cuts[0]) {
    result = cut.messages;
    // A cut drops the view's first message, so a summary there goes with it.
    rewrite = {
      summary: null,
      keptFrom: rewrite.summary === null ? cut.keptFrom : rewrite.keptFrom + cut.keptFrom - 1,
    };
    strategies.push("truncate");
    tokens = await count(result);
  }

  if (strategies.length > 0) {
    const event: CompactionEvent = {
      strategies,
      tokensBefore,
      tokensAfter: tokens,
      requestBytesBefore,
      messagesSummarized,
    };
    logger.info(event, "context compaction applied");
    return sent({ messages: result, didCompact: true, event, rewrite });
  }
  return sent({ messages: result, didCompact: false });
}

/**
 * The request's raw size as the view holds it: every tool result and
 * attachment, before any clearing. The adapter's wire format differs by a few
 * key names, which the 20% margin under the cap absorbs. The UTF-8 bytes of
 * `JSON.stringify({ system, messages, tools })`, summed a message at a time,
 * so the views truncation weighs share each message's size.
 */
function requestBytes(
  system: string,
  messages: ReadonlyArray<Message>,
  tools: ToolDefinition[] | undefined,
): number {
  const frame = Buffer.byteLength(JSON.stringify({ system, messages: [], tools }));
  return frame + messagesBytes(messages);
}

/** The messages' part of {@link requestBytes}: each message, and the commas between them. */
function messagesBytes(messages: ReadonlyArray<Message>): number {
  return R.sumBy(messages, messageBytes) + Math.max(0, messages.length - 1);
}

const messageSizes = new WeakMap<Message, number>();

function messageBytes(message: Message): number {
  const known = messageSizes.get(message);
  if (known !== undefined) return known;
  const size = Buffer.byteLength(JSON.stringify(message));
  messageSizes.set(message, size);
  return size;
}

/**
 * Fast-path check: should we skip the expensive countTokens call?
 * Returns true if the estimate is under the policy's `skipCountingBelowTokens`.
 *
 * Starting input for the *next* turn is:
 *   prev input + prev output + new user content
 * because the assistant's reply is persisted into history. Leaving the output
 * term out biases the estimate low by one response — enough to slip past the
 * threshold and skip counting when we shouldn't.
 *
 * `null` (no prior assistant row) or a negative sentinel (pre-migration /
 * row not carrying a real count) on either field means "unknown" → force a
 * real count.
 */
export function shouldSkipCounting(
  lastInputTokens: number | null,
  lastOutputTokens: number | null,
  newContentChars: number,
  policy: CompactionPolicy,
): boolean {
  if (lastInputTokens === null || lastInputTokens < 0) return false;
  if (lastOutputTokens === null || lastOutputTokens < 0) return false;
  const estimate = lastInputTokens + lastOutputTokens + Math.ceil(newContentChars / 4);
  return estimate < policy.skipCountingBelowTokens;
}

// --- Internal strategies ---

async function summarizePrefix(
  messages: Message[],
  system: string,
  summarize: (system: string, messages: Message[]) => Promise<string>,
  keepTurns: number,
  canSummarize: ContextManagerDeps["canSummarizePrefix"],
  abandoned: ContextManagerDeps["abandoned"],
): Promise<{ messages: Message[]; summarizedCount: number; summary: string | null }> {
  const unchanged = { messages, summarizedCount: 0, summary: null };
  // Keep the last keepTurns messages (user/assistant pairs)
  const rawSplit = Math.max(0, messages.length - keepTurns);
  if (rawSplit <= 0) return unchanged;

  const splitIdx = snapToPairBoundary(messages, rawSplit);
  if (splitIdx <= 0) return unchanged;
  // See `ContextManagerDeps.canSummarizePrefix` for why the caller decides.
  if (canSummarize && !canSummarize(splitIdx)) return unchanged;

  const prefix = messages.slice(0, splitIdx);
  const suffix = messages.slice(splitIdx);

  const summary = await summarize(system, prefix);
  if (abandoned?.()) return unchanged;

  // The summary replaces `prefix` entirely, so an empty one would leave
  // the header below standing in for that whole span of the conversation.
  // Reporting "summarized nothing" leaves the messages alone — the
  // caller's own convention — and emergency truncation still gets its
  // turn. Reachable when the summarization model spends its budget
  // reasoning and returns no text.
  if (summary.trim().length === 0) {
    logger.warn(
      { prefixLength: prefix.length },
      "summarization returned no text — keeping the prefix and falling through to truncation",
    );
    return unchanged;
  }

  const summaryMessage = formatSummaryMessage(summary);

  return {
    messages: [summaryMessage, ...suffix],
    summarizedCount: prefix.length,
    summary,
  };
}

/**
 * The views truncation reaches from `messages`: `messages` itself, then each
 * cut with fewer bytes than every view before it, the one that only puts the
 * truncation marker in place of the first message included. Cuts run until
 * one changes nothing, past any the marker makes larger than the messages it
 * replaces. They end at the marker and the tail, three messages on plain
 * alternation and five after a tool call
 * (`[marker, tool_use, tool_result, reply, current]`), which is the last view
 * unless the marker outweighs what it replaced.
 */
export function truncations(messages: ReadonlyArray<Message>): [Message[], ...Message[][]] {
  const [first, ...rest] = truncationCuts(messages);
  return [first.messages, ...rest.map((cut) => cut.messages)];
}

/** A view truncation reaches, and the position in its input of the first message it keeps. */
interface TruncationCut {
  messages: Message[];
  keptFrom: number;
}

/** {@link truncations}, each view with where its kept messages start in `messages`. */
function truncationCuts(messages: ReadonlyArray<Message>): [TruncationCut, ...TruncationCut[]] {
  let view: TruncationCut & { marked: boolean } = {
    messages: [...messages],
    keptFrom: 0,
    marked: false,
  };
  const cuts: [TruncationCut, ...TruncationCut[]] = [view];
  for (;;) {
    const next = truncateOldest(view.messages);
    // A cut is shorter, or as long and lighter: longer only by the marker,
    // which also makes it heavier. So the cuts end.
    if (
      next.messages.length >= view.messages.length &&
      messagesBytes(next.messages) >= messagesBytes(view.messages)
    ) {
      return cuts;
    }
    // A cut that changes the view drops at least its first message, the marker included.
    const cut = {
      messages: next.messages,
      keptFrom: view.keptFrom + next.dropped - (view.marked ? 1 : 0),
      marked: next.marked,
    };
    if (messagesBytes(cut.messages) < messagesBytes(R.last(cuts).messages)) cuts.push(cut);
    view = cut;
  }
}

/** What stands in for the messages a truncation dropped, when the first it keeps is not a user message. */
export function truncationMarker(): Message {
  return { role: "user", content: "[Earlier conversation history was truncated]" };
}

function truncateOldest(messages: Message[]): {
  messages: Message[];
  /** How many of `messages` the cut dropped. */
  dropped: number;
  /** Whether the cut leads with {@link truncationMarker}. */
  marked: boolean;
} {
  // Drop the oldest 30% of messages. This is a rough heuristic — the pipeline
  // re-counts after truncation, so overshooting is harmless (just drops a bit more).
  // Undershooting is caught by the re-count triggering another pass next turn.
  const dropCount = Math.max(
    0,
    Math.min(Math.max(Math.ceil(messages.length * 0.3), 2), messages.length - 2),
  );
  const snapped = Math.max(0, snapToPairBoundary(messages, dropCount));
  const result = messages.slice(snapped);

  // Ensure alternation — first message must be user role
  const marked = result.length > 0 && result[0]?.role !== "user";
  if (marked) result.unshift(truncationMarker());

  return { messages: result, dropped: snapped, marked };
}

// --- Pair-aware helpers ---

/** A sent or a stored message: what pairing reads is the same in both. */
type PairedMessage = Pick<Message, "role"> & {
  content: string | ReadonlyArray<{ type: string; harness?: HarnessTag | undefined }>;
};

/** A user row that belongs to the row before it: any user row but a turn's own. */
function attachesToPrevious(msg: PairedMessage): boolean {
  return msg.role === "user" && !isTurnRowContent(msg.content);
}

/**
 * Adjust a split index so the suffix (messages[idx:]) never starts with a
 * user row that belongs to the row before it. Tool results snap backward to
 * include the assistant message that produced the tool_uses; a harness-tagged
 * row (the continuation prompt) to the user row it follows, and on from there
 * when that is a tool-result row.
 *
 * Used by both summarize (snap = summarize less, keep more) and truncate
 * (snap = drop less, keep more) — both prefer keeping an extra pair over
 * violating Anthropic's pairing invariant.
 */
export function snapToPairBoundary(
  messages: ReadonlyArray<PairedMessage>,
  splitIdx: number,
): number {
  let idx = splitIdx;
  while (idx > 0 && idx < messages.length) {
    const msg = messages[idx];
    if (msg && attachesToPrevious(msg)) {
      idx--;
    } else {
      break;
    }
  }
  return idx;
}
