/**
 * In-loop repair classifier and budgets (Class C model misbehavior) +
 * fingerprint helper for Class D loop-pathology detection.
 *
 * The streaming agent loop consults {@link classifyPostStream} /
 * {@link classifyStreamError} after each iteration's stream drains (or
 * throws). When the classifier returns a `repair` outcome, the loop
 * applies the per-subtype repair (continuation prompt, non-streaming
 * replay) and re-enters; on budget exhaustion or an immediate-degrade
 * subtype, the loop exits with a degraded result and the orchestrator
 * posts the user-facing apology.
 *
 * For Class D, {@link computeIterationFingerprint} produces a stable hash
 * over an iteration's tool calls (tool name + canonical-JSON args). The
 * loop maintains consecutive + cumulative counters keyed by this hash and
 * trips into the same degraded off-ramp when the model keeps issuing the
 * same side-effect-free tool calls.
 *
 * The repair *semantics* live here; the *budget bookkeeping* and the
 * fingerprint counters live in the loop's control state (`loop/control.ts`),
 * rebuilt from the turn's stored iterations. See
 * `design/agent-resilience.md` → Class C / Class D.
 */

import type { Logger } from "pino";
import * as R from "remeda";
import { extractText } from "../llm/content.js";
import { ProviderProtocolError, ToolArgsCutOffError } from "../llm/errors.js";
import { RefusalError } from "../llm/fallback.js";
import type { LlmProvider } from "../llm/provider.js";
import type {
  ContentBlock,
  Message,
  StopReason,
  ToolDefinition,
  ToolResultClearing,
  ToolUseBlock,
} from "../llm/types.js";
import { canonicalJson, sha256 } from "../util/canonical-json.js";
import { beforeExternalContent } from "./envelope.js";
import { countServerMismatches } from "./server-mismatches.js";

/**
 * Subtypes the in-loop classifier emits on the degraded off-ramp.
 *
 *  - `empty_end_turn`, `stream_truncation`, `refusal` — Class C model
 *    misbehavior subtypes ({@link classifyPostStream},
 *    {@link classifyStreamError}).
 *  - `context_overflow` — the request overran the model's context window
 *    ({@link classifyPostStream}). Immediate-degrade with no repair: the
 *    only thing that would help is a smaller request, and compaction runs
 *    pre-flight per turn, outside the loop.
 *  - `max_tokens` — the reply hit its output cap. The repair answers a
 *    cut-off tool call with an `is_error` tool_result so the model can
 *    retry it smaller; the degrade covers budget exhaustion, a turn that
 *    keeps reaching the cap ({@link limitOutputCapped}) and a reply with no
 *    text to keep ({@link classifyPostStream}). A cut-off reply
 *    that *does* carry text is neither — see the `truncated` arm of
 *    {@link TurnOutcome}.
 *  - `stuck_loop`, `stuck_loop_cumulative` — Class D loop-pathology trips
 *    fired from the loop body when {@link computeIterationFingerprint}
 *    repeats without an observable side effect.
 *
 * Tool-arg validation (Zod failures inside a tool handler) is **not** a
 * subtype — it rides on the existing unbounded `is_error: true`
 * tool_result channel inside the loop (`loop.ts`). The design doc is
 * explicit that tool-arg feedback is capped only by
 * `DEFAULT_MAX_ITERATIONS`, not by the Class C budget.
 */
export type RepairSubtype =
  | "empty_end_turn"
  | "stream_truncation"
  | "refusal"
  | "context_overflow"
  | "max_tokens"
  | "stuck_loop"
  | "stuck_loop_cumulative"
  | "volume_cluster";

/**
 * Subtypes that can land on the degraded off-ramp. `volume_cluster` is a
 * repair only — the loop continues and never degrades on it.
 */
export type DegradeSubtype = Exclude<RepairSubtype, "volume_cluster">;

/**
 * Subset of {@link RepairSubtype} that carries a per-turn repair budget.
 * Refusal and context overflow are excluded — both are immediate-degrade
 * with nothing to decrement. Class D subtypes are excluded — they're
 * trip-only (loop-pathology), no repair attempt to budget against. Used to
 * keep the `repair` arm of {@link TurnOutcome} narrow so a
 * `budgets[outcome.subtype]--` decrement is always sound.
 */
export type BudgetedSubtype = keyof RepairBudgets;

/**
 * Mutable budget tracker passed through the loop. Each repair attempt
 * decrements the matching counter; classify routes through `degrade` once
 * a counter reaches 0 for its subtype's repair-eligible cases. Refusal
 * has no entry — it's immediate-degrade with nothing to decrement.
 */
export interface RepairBudgets {
  empty_end_turn: number;
  stream_truncation: number;
  max_tokens: number;
}

/**
 * Per-subtype repair budget starting values. Tracked per turn. Per-subtype
 * rather than shared because the subtypes have genuinely different failure
 * dynamics — exhausting one shouldn't lock out the other.
 *
 *  - `empty_end_turn: 1` — Anthropic's documented recovery is a single
 *    continuation nudge.
 *  - `stream_truncation: 1` — one non-streaming replay of the same turn.
 *  - `max_tokens: 1` — one cut-off tool call answered with an `is_error`
 *    tool_result. A second cut-off call in the same turn means the model
 *    didn't take the hint, and each attempt re-bills the whole input.
 *
 * Refusal and context overflow have no budget entry: the classifier
 * degrades immediately and the loop never decrements anything on either
 * path. If a future "try refusal-recovery prompt" experiment wants a
 * budget, it can re-add the field deliberately with logic.
 */
export const INITIAL_BUDGETS: Readonly<RepairBudgets> = Object.freeze({
  empty_end_turn: 1,
  stream_truncation: 1,
  max_tokens: 1,
});

export function freshBudgets(): RepairBudgets {
  return { ...INITIAL_BUDGETS };
}

/**
 * What `repairTurn` does for a given subtype.
 *
 *  - `continuation_prompt`: append a user turn carrying `text`, tagged
 *    `harness: "continuation"`, for the next iteration. It is persisted with
 *    the turn: the reply's thinking is bound to it, so dropping it would
 *    edit history the next turn replays.
 *  - `stream_replay`: replay the just-failed turn with `stream: false`.
 *    The non-streaming response should complete the partial output.
 *  - `tool_args_cut_off`: answer the named tool call — the one the output
 *    cap cut off mid-arguments — with a synthetic `is_error` tool_result
 *    instead of running it, and carry on with the iteration. Every other
 *    call in the same iteration runs normally.
 */
export type RepairInstructions =
  | { kind: "continuation_prompt"; text: string }
  | { kind: "stream_replay" }
  | { kind: "tool_args_cut_off"; toolUseId: string; toolName: string };

/**
 * Classifier output.
 *
 *  - `ok`: stream is fine, the loop proceeds with the normal hasToolUse gate.
 *  - `repair`: the loop should apply the instructions, decrement the
 *    matching budget, and re-iterate.
 *  - `degrade`: the loop exits and the orchestrator posts the degraded
 *    reply. Every classifier `degrade` carries a `subtype` tag; the
 *    iteration-cap backstop bypasses the classifier entirely and is the
 *    only callsite that constructs a degraded result with `subtype: null`.
 *  - `truncated`: a text reply cut off at the output cap. It is the final
 *    answer and stays, but the loop marks it with {@link truncationNotice}
 *    and flags the result, so nobody downstream takes it for a finished one.
 */
export type TurnOutcome =
  | { kind: "ok" }
  | { kind: "repair"; subtype: BudgetedSubtype; instructions: RepairInstructions }
  | { kind: "degrade"; reason: string; subtype: DegradeSubtype }
  | { kind: "truncated" };

/**
 * {@link classifyPostStream}'s verdicts: every {@link TurnOutcome} but a
 * stream replay, which only a stream error asks for
 * ({@link classifyStreamError}).
 */
export type PostStreamOutcome =
  | Exclude<TurnOutcome, { kind: "repair" }>
  | {
      kind: "repair";
      subtype: BudgetedSubtype;
      instructions: Exclude<RepairInstructions, { kind: "stream_replay" }>;
    };

/**
 * Classify the just-finished turn based on its drained content and
 * stop_reason. Runs at the post-stream hook point (after content blocks
 * are reconstructed, before the `hasToolUse` gate). Returns `ok` for the
 * normal path so the loop's existing flow continues unchanged.
 *
 * A second hook point exists where `closeIteration` takes an iteration's
 * tool results — but tool-arg validation feedback rides on the existing
 * unbounded `is_error: true` channel and is **not** a Class C subtype.
 * That hook intentionally has no repair triggers today.
 */
export function classifyPostStream(
  content: ReadonlyArray<ContentBlock>,
  stopReason: StopReason,
  budgets: RepairBudgets,
): PostStreamOutcome {
  if (stopReason === "refusal") {
    // Refusal is immediate-degrade — no budget consulted, no repair
    // attempt. Re-prompting the same model on policy is the wrong shape;
    // a fallback chain (future) would have to opt in explicitly.
    return {
      kind: "degrade",
      reason: "model returned a policy refusal",
      subtype: "refusal",
    };
  }

  if (stopReason === "context_overflow") {
    // Immediate-degrade, and deliberately blind to `content.length`. An
    // overflow that emitted some text is a truncated turn, not a complete
    // one: returning `ok` would persist the fragment as the model's final
    // answer. Both the empty and partial cases exit here, and the loop
    // drops the offending assistant message before returning (see
    // design/agent-resilience.md → Persistence boundary on a degraded
    // turn), so no half-answer lands in history claiming to be finished.
    //
    // No repair arm: compaction is a pre-flight stage in `handle-message`
    // (design/context-management.md), so the loop has no lever to shrink
    // the request mid-turn. Every in-loop repair appends to the request,
    // which is exactly what a full window cannot absorb. Ending the turn
    // hands control back to the orchestrator, whose next turn re-runs
    // compaction against the freshly-grown history.
    return {
      kind: "degrade",
      reason: "request exceeded the model's context window",
      subtype: "context_overflow",
    };
  }

  if (stopReason === "max_tokens") {
    return classifyOutputCap(content, budgets);
  }

  if (stopReason === "end_turn" && content.length === 0) {
    if (budgets.empty_end_turn > 0) {
      return {
        kind: "repair",
        subtype: "empty_end_turn",
        instructions: {
          kind: "continuation_prompt",
          text: "Please complete your response.",
        },
      };
    }
    return {
      kind: "degrade",
      reason: "model returned an empty turn",
      subtype: "empty_end_turn",
    };
  }

  return { kind: "ok" };
}

/**
 * The `max_tokens` arm of {@link classifyPostStream}: the request fit, the
 * reply didn't. What survives depends on where the cap cut it.
 *
 * Blocks are generated in order and the cap stops generation, so the *last*
 * block is the only one that can be incomplete. Everything before it is
 * whole, including tool calls — which is what lets the repair answer one
 * cut-off call while its siblings run.
 *
 * That ordering is exact only where the adapter preserves it. `anthropic.ts`
 * does; `openai-compat.ts` buffers tool calls and appends them after the
 * text, and the Chat Completions format carries no ordering between
 * `content` and `tool_calls` at all. On that path a capped turn ending in
 * prose after complete calls reads as a cut-off call, so the last call is
 * refused rather than run — an iteration wasted in the safe direction.
 *
 * Nothing here re-requests the reply: the cap is already the model's
 * resolved `maxOutputTokens`, and the continuation shapes that would carry
 * it either put words in the user's mouth or rewrite history. The
 * tool_result the repair appends does neither — see
 * design/agent-resilience.md → Truncated reply.
 */
function classifyOutputCap(
  content: ReadonlyArray<ContentBlock>,
  budgets: RepairBudgets,
): PostStreamOutcome {
  const last = content.at(-1);
  if (last?.type === "tool_use") {
    // The cap landed inside this call's arguments: `jsonrepair` closes them
    // into an object that still validates, so running it would act on
    // truncated input (a half-written file, a clipped message). Answering
    // keeps the turn going, and keeps the tool_use/tool_result pairing that
    // dropping the block would break.
    if (budgets.max_tokens > 0) {
      return {
        kind: "repair",
        subtype: "max_tokens",
        instructions: { kind: "tool_args_cut_off", toolUseId: last.id, toolName: last.name },
      };
    }
    return {
      kind: "degrade",
      reason: "reply hit the output token limit during a tool call",
      subtype: "max_tokens",
    };
  }
  if (content.some((b) => b.type === "tool_use")) {
    // The cap cut trailing prose or reasoning, after the tool calls were
    // already complete. They run, and their results give the model the room
    // to finish what it was saying.
    return { kind: "ok" };
  }
  if (!content.some((b) => b.type === "text" && b.text.trim().length > 0)) {
    // The allowance went on reasoning, or on nothing at all. There is no
    // partial answer to keep.
    return {
      kind: "degrade",
      reason: "reply hit the output token limit before producing any text",
      subtype: "max_tokens",
    };
  }
  return { kind: "truncated" };
}

/**
 * Which capped response of a turn degrades it instead of carrying it on. Each
 * is billed for a full cap of output on top of the grown input, and nothing
 * else ends such a turn before the iteration cap: its responses differ, so
 * Class D never trips.
 */
export const MAX_OUTPUT_CAPPED_ITERATIONS = 3;

/**
 * `outcome`, or a degrade when the turn has reached
 * {@link MAX_OUTPUT_CAPPED_ITERATIONS} and this capped response's tool calls
 * would carry it on; `outputCapped` counts this response. A capped reply with
 * no calls ends the turn anyway, so its outcome stands.
 */
export function limitOutputCapped(
  outcome: PostStreamOutcome,
  response: { content: ReadonlyArray<ContentBlock>; stopReason: StopReason },
  outputCapped: number,
): PostStreamOutcome {
  const goesOn =
    response.stopReason === "max_tokens" && response.content.some((b) => b.type === "tool_use");
  if (!goesOn || outputCapped < MAX_OUTPUT_CAPPED_ITERATIONS) return outcome;
  return {
    kind: "degrade",
    reason: "the turn kept reaching the output token limit",
    subtype: "max_tokens",
  };
}

/**
 * The synthetic `is_error` tool_result content the loop puts in place of a
 * call whose arguments the output cap cut off. Names the cause so the model
 * doesn't read it as a tool failure it should retry unchanged, and the way
 * out: the same work in smaller pieces.
 */
export function formatCutOffToolArgsContent(toolName: string): string {
  return (
    `The arguments for \`${toolName}\` were cut off at the model's output limit, so the call was ` +
    "not run. Nothing was written or sent. Split the work into smaller calls, or reply to the " +
    "user with what you have."
  );
}

/**
 * What the loop appends to a text reply that {@link classifyPostStream}
 * returned as `truncated` — streamed after the partial text and persisted as
 * a trailing text block on the same assistant message, tagged
 * `harness: "truncation_notice"`, so the live view, the transcript, and the
 * model's own history on the next turn all show that the reply stops short.
 *
 * It sits one blank line below the text, counting newlines the reply already
 * ends with. A cut inside a fenced code block closes the fence first, at the
 * opener's indent: a block inside a list item is indented to the item's
 * content, and an unindented closer would end the list and open a new block
 * that swallows the marker.
 */
export function truncationNotice(partialText: string): string {
  const fence = openCodeFence(partialText);
  const newlines = trailingNewlines(partialText);
  const close = fence === null ? "" : `${newlines > 0 ? "" : "\n"}${fence.indent}${fence.run}`;
  const gap = fence === null ? Math.max(0, 2 - newlines) : 2;
  return `${close}${"\n".repeat(gap)}[Reply cut off: it reached the model's output limit.]`;
}

/**
 * Count of `\n` at the end of `text`. A backward scan rather than
 * `/\n*$/`, which retries from every position of a newline run and so goes
 * quadratic on the runaway output that tends to hit the cap.
 */
function trailingNewlines(text: string): number {
  let count = 0;
  while (count < text.length && text[text.length - 1 - count] === "\n") count++;
  return count;
}

/**
 * CommonMark fence lines: up to three spaces of indent, then a run of three
 * or more backticks or tildes, then the info string (opener) or nothing but
 * whitespace (closer).
 */
const FENCE_LINE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

interface OpenFence {
  indent: string;
  run: string;
}

/**
 * The opener of a code block still open at the end of `text`, or null. A
 * closer must use the opener's character and be at least as long; a backtick
 * "opener" whose info string contains a backtick is inline code, not a fence.
 */
function openCodeFence(text: string): OpenFence | null {
  // Split on both endings: `\r` is a line terminator, so a `\r`-suffixed line
  // matches no fence pattern at all — CRLF output would leave an open block
  // unclosed, or a closed one reopened over finished prose.
  return text.split(/\r?\n/).reduce<OpenFence | null>((open, line) => {
    const match = FENCE_LINE.exec(line);
    const indent = match?.[1] ?? "";
    const run = match?.[2];
    const rest = match?.[3] ?? "";
    if (run === undefined) return open;
    if (open === null) return run.startsWith("`") && rest.includes("`") ? null : { indent, run };
    const closes = run[0] === open.run[0] && run.length >= open.run.length && rest.trim() === "";
    return closes ? null : open;
  }, null);
}

/**
 * The failure arms of {@link TurnOutcome}, used as the return shape of
 * {@link classifyStreamError} — an error never produces an `ok` or
 * `truncated` outcome, so narrowing this in the caller is cleaner than
 * re-checking `.kind` against the full union.
 */
export type StreamErrorOutcome = Extract<TurnOutcome, { kind: "repair" | "degrade" }>;

/**
 * Classify an error thrown out of the stream-drain section of an iteration.
 *
 *  - `ToolArgsCutOffError`: the unparseable arguments are the ones the
 *    output cap cut off. Immediate `max_tokens` degrade — the replay would
 *    send the same request into the same cap, and even a replay that parsed
 *    would stop at `max_tokens` with a tool call, which
 *    {@link classifyPostStream} degrades anyway.
 *  - `ProviderProtocolError`: the streamed tool-arg JSON failed to parse
 *    even after `jsonrepair`. The design doc treats this as the
 *    `stream_truncation` subtype — a non-streaming replay often completes
 *    where the chunked stream did not.
 *  - `RefusalError`: a content-policy refusal raised at create-time
 *    (typically OpenAI's 400 + `content_policy_violation`). Immediate
 *    degrade, same as the `stop_reason: "refusal"` path.
 *
 * Returns `undefined` when the error is not a Class C signal — callers
 * must propagate it untouched (Class A / B handling lives in the
 * orchestrator and provider chain).
 */
export function classifyStreamError(
  err: unknown,
  budgets: RepairBudgets,
): StreamErrorOutcome | undefined {
  if (err instanceof ToolArgsCutOffError) {
    return {
      kind: "degrade",
      reason: "reply hit the output token limit during a tool call",
      subtype: "max_tokens",
    };
  }
  if (err instanceof ProviderProtocolError) {
    if (budgets.stream_truncation > 0) {
      return {
        kind: "repair",
        subtype: "stream_truncation",
        instructions: { kind: "stream_replay" },
      };
    }
    return {
      kind: "degrade",
      reason: "streamed tool-call arguments could not be parsed",
      subtype: "stream_truncation",
    };
  }
  if (err instanceof RefusalError) {
    return {
      kind: "degrade",
      reason: "model refused the request",
      subtype: "refusal",
    };
  }
  return undefined;
}

/**
 * The text the orchestrator shows the user when a turn ends via the
 * degraded off-ramp. Refusal, context overflow and `max_tokens` each carry a
 * subtype-specific message because the user's next move differs; every
 * other subtype shares the same apology.
 */
export function degradedReplyText(subtype: DegradeSubtype | null): string {
  if (subtype === "refusal") {
    return "The model declined that request. Try rephrasing, or switch model with `/model`.";
  }
  if (subtype === "context_overflow") {
    return "This conversation is too long for the model's context window. Start a fresh one with `/new`, or switch to a larger-context model with `/model`.";
  }
  if (subtype === "max_tokens") {
    return "My reply hit the model's output limit before it was complete, so I stopped there — anything I had already done this turn stands. Try asking for a shorter answer, or splitting the task into smaller steps.";
  }
  return "I had trouble generating a clean response — the model returned an output I couldn't process. Could you rephrase or try again?";
}

/**
 * Default wall-clock cap for {@link synthesizeDegradedReply}. The user
 * is already waiting on a failed turn — tighter than a normal request
 * budget so the apology doesn't extend the perceived hang.
 */
export const DEGRADED_SYNTHESIS_TIMEOUT_MS = 5000;

/**
 * Output cap for the synthesis call, set by two opposing pressures.
 *
 * Models that think by default draw reasoning from the same allowance as
 * the reply, so a cap sized for three sentences can be spent entirely on
 * thinking and return no text — the fixed fallback and `ok: false`.
 *
 * `context_overflow` pulls the other way: the API counts
 * `input_tokens + max_tokens` against the window, so on the one subtype
 * whose failure *was* that the history didn't fit, every token reserved
 * for output is one the history loses. A reply that stops short still
 * beats a request the model refuses outright.
 */
function synthesisMaxTokens(subtype: DegradeSubtype | null): number {
  return subtype === "context_overflow" ? 512 : 4096;
}

/**
 * Inputs to {@link synthesizeDegradedReply}. The `messages` slice is the
 * full conversation history at the point of degrade — the model needs
 * it to know what the user asked and what was attempted. `reason` and
 * `subtype` say why the loop degraded.
 */
export interface SynthesizeDegradedReplyDeps {
  provider: LlmProvider;
  model: string;
  /** The system prompt the loop's requests sent. */
  system: string;
  /** The tool definitions the loop's requests sent, in their order. */
  tools: ReadonlyArray<ToolDefinition>;
  messages: ReadonlyArray<Message>;
  reason: string;
  subtype: DegradeSubtype | null;
  /** The turn's Strategy 1 intent, so the history is cleared as the loop's requests were. */
  clearToolResults: ToolResultClearing;
  /** The site the request's server mismatches count under: `stage` for a pipeline turn. */
  site: "fork" | "stage";
  log: Logger;
  /** Wall-clock cap; defaults to {@link DEGRADED_SYNTHESIS_TIMEOUT_MS}. */
  timeoutMs?: number;
}

export interface SynthesizeDegradedReplyResult {
  /** Text to post as the user-facing degraded reply. */
  text: string;
  /** `true` when the synthesis LLM call returned usable text. */
  ok: boolean;
}

/**
 * One-shot LLM call, with tools disabled, that produces a user-facing
 * explanation of why the turn degraded. Replaces the fixed
 * {@link degradedReplyText} baseline with a model-generated 1–3 sentence
 * reply naming what was attempted, what went wrong, and one concrete next
 * step.
 *
 * Constraints (all enforced at the callsite; see
 * `design/agent-resilience.md` → Tools-free synthesis on degrade):
 *
 * - The turn's `system` and `tools`, which the replayed thinking blocks are
 *   bound to, with `toolChoice: "none"` — tools disabled at the API level,
 *   against a model trying to call one from a stale instruction. The
 *   instruction goes in a user message after the history.
 * - The turn's Strategy 1 intent, so the history is cleared as the loop's
 *   requests were.
 * - `temperature: 0` — predictability matters more than variety on a
 *   failure reply. Best-effort: dropped by the Anthropic adapter (the
 *   Messages API rejects sampling parameters) and for OpenAI's reasoning
 *   models without a `none` effort; those with one run at `none` to keep it
 *   (design/providers.md → Architecture). The reply is one to three
 *   sentences either way.
 * - Single attempt, no Class C repair — if it fails for any reason
 *   (timeout, refusal, provider outage), fall back to the fixed string
 *   and emit `agent.degrade.synthesis` with `ok: false`.
 * - Wall-clock cap via `AbortSignal.timeout`, which aborts the request
 *   when it fires.
 * - Same provider as the failing turn — switching providers on the
 *   apology message is a non-sequitur; the conversation is already
 *   paying for that model's quirks.
 *
 * Provider-outage during synthesis falls through cleanly to the fixed
 * string. A `synthesis ok: false` spike correlated with provider-outage
 * events is an upstream symptom, not a synthesis-logic bug.
 *
 * The provider's `input_transformations` count under `site`, so the
 * caller runs this once per reply it stores.
 *
 * The `context_overflow` subtype still attempts synthesis. The call is not
 * a re-run of the failed turn: it keeps the output cap tight (see
 * {@link synthesisMaxTokens}), which is sometimes enough headroom for the
 * same history to fit. When it isn't, the provider answers with an overflow
 * and no content, which lands on the empty-text fallback below.
 */
export async function synthesizeDegradedReply(
  deps: SynthesizeDegradedReplyDeps,
): Promise<SynthesizeDegradedReplyResult> {
  const { provider, model, system, tools, messages, reason, subtype, clearToolResults, site, log } =
    deps;
  const timeoutMs = deps.timeoutMs ?? DEGRADED_SYNTHESIS_TIMEOUT_MS;

  const reasonHuman = humanReasonForDegrade(subtype, reason);
  const instruction =
    `You hit a stopping condition before completing the user's most recent request: ${reasonHuman}.\n\n` +
    "Tools are disabled for this reply. Write a 1–3 sentence message to the user covering: " +
    "(1) what you were trying to do, (2) what went wrong, " +
    "(3) one concrete next step they can take (rephrase, try a different model, try later, etc.). " +
    "Be direct. No verbose apology, no caveats about being an AI.";

  const fallback = degradedReplyText(subtype);

  const start = Date.now();
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await provider.chat(
      {
        model,
        system,
        messages: [...messages, { role: "user", content: instruction }],
        tools: [...tools],
        toolChoice: "none",
        temperature: 0,
        maxTokens: synthesisMaxTokens(subtype),
        clearToolResults,
      },
      { signal },
    );
    countServerMismatches(response.inputTransformations ?? [], site);

    const text = extractText(response.content).trim();
    const refused = response.stopReason === "refusal";

    if (refused || text.length === 0) {
      log.warn(
        {
          event: "agent.degrade.synthesis",
          reason,
          subtype,
          tokensIn: response.usage.inputTokens,
          tokensOut: response.usage.outputTokens,
          durationMs: Date.now() - start,
          ok: false,
          fallback: refused ? "refusal" : "empty_text",
        },
        "degraded synthesis returned no usable text — falling back to fixed string",
      );
      return { text: fallback, ok: false };
    }

    log.warn(
      {
        event: "agent.degrade.synthesis",
        reason,
        subtype,
        tokensIn: response.usage.inputTokens,
        tokensOut: response.usage.outputTokens,
        durationMs: Date.now() - start,
        ok: true,
      },
      "degraded synthesis produced reply",
    );
    return { text, ok: true };
  } catch (err) {
    log.warn(
      {
        event: "agent.degrade.synthesis",
        reason,
        subtype,
        durationMs: Date.now() - start,
        ok: false,
        fallback: signal.aborted
          ? "timeout"
          : err instanceof RefusalError
            ? "refusal"
            : err instanceof ProviderProtocolError
              ? "protocol"
              : "error",
        err,
      },
      "degraded synthesis failed — falling back to fixed string",
    );
    return { text: fallback, ok: false };
  }
}

/**
 * Human-readable rendering of a degrade `(subtype, reason)` pair for
 * the synthesis instruction. The loop's `reason` string is internal
 * (e.g. `"stuck_loop"`, `"iteration_cap"`); the model gets a sentence
 * it can quote back to the user.
 */
function humanReasonForDegrade(subtype: DegradeSubtype | null, reason: string): string {
  switch (subtype) {
    case "empty_end_turn":
      return "you produced an empty turn where a response was expected";
    case "stream_truncation":
      return "your response stream was truncated mid-tool-call and the recovery replay also failed to parse";
    case "refusal":
      return "you declined the request on policy grounds";
    case "context_overflow":
      return "the conversation plus your reply exceeded the model's context window, so the turn was cut off";
    case "max_tokens":
      return "your reply reached the output token limit before it was complete, so nothing in it was acted on";
    case "stuck_loop":
      return "the loop detected the same tool call repeated three times in a row without observable progress";
    case "stuck_loop_cumulative":
      return "the loop detected the same tool call recurring across iterations without observable progress";
    case null:
      // Iteration-cap backstop. `reason: "iteration_cap"` is the only
      // null-subtype path today; enumerate explicitly rather than
      // interpolating `reason` so a future caller passing user-derived
      // text can't slip prompt content into the instruction.
      if (reason === "iteration_cap") {
        return "the conversation hit its iteration-count limit before producing a final reply";
      }
      return "the conversation hit an unspecified stopping condition";
  }
}

/**
 * Class D trip thresholds. Two layered triggers per the design:
 *
 *  - `consecutive`: three consecutive side-effect-free iterations with
 *    the same fingerprint. Catches a model emitting the same
 *    read-only tool call back-to-back.
 *  - `cumulative`: same fingerprint accumulates five side-effect-free
 *    occurrences total across the run, regardless of consecutiveness.
 *    Catches alternating patterns (`A, B, A, B, A`) the consecutive
 *    rule alone would miss.
 *
 * `DEFAULT_MAX_ITERATIONS = 20` in the loop stays as the backstop.
 * See design/agent-resilience.md → Class D.
 */
export const CLASS_D_CONSECUTIVE_LIMIT = 3;
export const CLASS_D_CUMULATIVE_LIMIT = 5;

/**
 * Decide which (if any) Class D subtype trips given the current
 * side-effect-free counters for one fingerprint. Returns `null` when
 * neither threshold is reached so the caller proceeds with the next
 * LLM iteration.
 *
 * Consecutive is checked first because it's the tighter trigger — three
 * consecutive matches will also have a cumulative count >= 3, but the
 * subtype tag distinguishes the failure shape the model exhibited and
 * the proposed failure-reflector buckets them separately.
 */
export function classifyClassDTrip(
  consecutiveCount: number,
  cumulativeCount: number,
): "stuck_loop" | "stuck_loop_cumulative" | null {
  if (consecutiveCount >= CLASS_D_CONSECUTIVE_LIMIT) return "stuck_loop";
  if (cumulativeCount >= CLASS_D_CUMULATIVE_LIMIT) return "stuck_loop_cumulative";
  return null;
}

/**
 * Compute the Class D loop-pathology fingerprint for one iteration's
 * tool calls.
 *
 * Hash structure: `sha256` over the sorted list of `(name, sha256(args))`
 * pairs. The inner list is sorted by `(name, args-hash)` so a model that
 * varies the emission order of parallel-safe tool calls between
 * iterations — `[search, fetch]` then `[fetch, search]` with otherwise
 * identical args — still produces the same fingerprint; the fingerprint
 * asks "did this iteration do the same work as the previous one?" and
 * emission order isn't part of the work.
 *
 * Args are stringified through the `canonicalize` library (RFC 8785 JSON
 * Canonicalization Scheme) so object key order (`{a: 1, b: 2}` vs
 * `{b: 2, a: 1}`) doesn't move the hash. Args are model output, so
 * {@link canonicalJson} is total: the loop's call site treats a throw from
 * here as fatal to the turn, and no dedup signal is worth that.
 *
 * Assistant text is deliberately **excluded** — text prefixes are
 * brittle (timestamps, hedging preambles, emoji noise), so two iterations
 * doing identical redundant tool work but emitted with different openers
 * would otherwise not match. The side-effect gate in the loop already
 * protects pure-text replies, so the text component would only add false
 * negatives.
 *
 * Returns `null` when the iteration produced no tool calls — a text-only
 * iteration exits the loop through the `!hasToolUse` gate and has no
 * fingerprint to compare against.
 *
 * See `design/agent-resilience.md` → Class D.
 */
export function computeIterationFingerprint(toolUses: ReadonlyArray<ToolUseBlock>): string | null {
  if (toolUses.length === 0) return null;
  const pairs = toolUses.map((b) => `${b.name}:${sha256(canonicalJson(b.input))}`).sort();
  return sha256(pairs.join("|"));
}

/**
 * Per-tool history within one turn — the counts and outcome tally the
 * volume-cluster trigger needs to decide an iteration's intercept
 * verdict and shape its nudge text. Built in one pass over the turn's
 * accumulated message array by {@link summarizeToolHistory}, keyed by
 * tool name.
 *
 * - `callCount`: every `tool_use` block the model emitted for this tool
 *   this turn. The nudge text shows this number because the model
 *   thinks in calls, not batches.
 * - `priorBatchCount`: distinct prior iterations (assistant messages
 *   before the last one in `messages[fromIdx..]`) that emitted any
 *   `tool_use` for this tool. The unit the budget compares against.
 *   Per-iteration counting distinguishes "model re-deciding to call T"
 *   (multiple iterations — the stuck-loop signature) from "model
 *   decided to parallel-call T N times in one shot" (one iteration,
 *   N blocks).
 * - `outcomes`: tool_results paired by id back to same-name tool_use
 *   blocks. This tool's own prior volume-cluster nudges are excluded
 *   from the count and reasons so the helper stays pure under
 *   recursion — a model that ignores a nudge and emits another batch
 *   doesn't see the prior nudge text quoted as a "failure reason" in
 *   the next nudge.
 */
export interface ToolHistorySummary {
  callCount: number;
  priorBatchCount: number;
  outcomes: {
    successes: number;
    failures: number;
    /** First-line summaries of failure tool_result content, deduped. */
    failureReasons: string[];
  };
}

/**
 * Build per-tool history summaries for every tool that appeared in
 * `messages[fromIdx..]`. Single pass over the turn's accumulated
 * message array, keyed by tool name.
 *
 * Derives from the message array rather than maintaining a separate
 * counter — a retried iteration rebuilds the loop from stored rows,
 * so a closure-held counter would silently reset mid-turn. Scanning the
 * already-built message array reflects the actual current state regardless
 * of replay topology. See
 * `design/agent-resilience.md` → "Implementation note: derive, don't
 * store".
 *
 * `priorBatchCount` semantics: count of distinct assistant messages in
 * the slice carrying a `tool_use` for that tool, **excluding the very
 * last message in the slice if it is one of them**. Matches the
 * volume-cluster call-site contract — the trigger calls this helper
 * after pushing the current iteration's assistant message, so the
 * "current" batch sits at the tail and gets excluded; the caller does
 * `batchCount = priorBatchCount + 1` to include it. When the slice's
 * last message is a user `tool_result` (no current iteration pending)
 * no exclusion applies and `priorBatchCount` equals the total number
 * of distinct same-tool batches in the slice. `callCount` and
 * `outcomes` are unaffected by this exclusion.
 */
export function summarizeToolHistory(
  messages: ReadonlyArray<Message>,
  fromIdx: number,
): Map<string, ToolHistorySummary> {
  const slice = messages.slice(fromIdx);
  const lastIdx = slice.length - 1;

  // Every tool_use block, tagged with its assistant-message index so
  // priorBatchCount can count distinct prior iterations.
  const toolUses = R.pipe(
    slice,
    R.flatMap((msg, idx) =>
      msg.role === "assistant" && Array.isArray(msg.content)
        ? msg.content
            .filter((b) => b.type === "tool_use")
            .map((b) => ({ name: b.name, id: b.id, msgIdx: idx }))
        : [],
    ),
  );

  const usesByTool = R.groupBy(toolUses, (u) => u.name);
  const idToName = new Map(toolUses.map((u) => [u.id, u.name] as const));

  // Tool_results paired back to their tool name via the tool_use id
  // index. Excludes prior volume-cluster nudges, by their harness tag, so
  // the helper stays pure under recursion: a nudge is no outcome of its tool.
  const resultsByTool = R.pipe(
    slice,
    R.flatMap((msg) =>
      msg.role === "user" && Array.isArray(msg.content)
        ? msg.content.filter((b) => b.type === "tool_result")
        : [],
    ),
    R.flatMap((r) => {
      const name = idToName.get(r.toolUseId);
      if (name === undefined || r.harness === "volume_nudge") return [];
      return [{ name, result: r }];
    }),
    R.groupBy((x) => x.name),
  );

  const names = new Set([...Object.keys(usesByTool), ...Object.keys(resultsByTool)]);

  return new Map(
    R.pipe(
      [...names],
      R.map((name) => {
        const uses = usesByTool[name] ?? [];
        const results = (resultsByTool[name] ?? []).map((x) => x.result);
        const failures = results.filter((r) => r.isError === true);
        const priorMsgIdxs = new Set(uses.map((u) => u.msgIdx).filter((idx) => idx !== lastIdx));

        return [
          name,
          {
            callCount: uses.length,
            priorBatchCount: priorMsgIdxs.size,
            outcomes: {
              successes: results.length - failures.length,
              failures: failures.length,
              failureReasons: R.unique(
                failures.map((r) => firstLineSummary(r.content)).filter((s) => s !== null),
              ),
            },
          },
        ] as const;
      }),
    ),
  );
}

/**
 * The first line of a failure in the tool's own words. The nudge that quotes
 * it is the loop's text, so what the failure holds from outside stays out.
 */
function firstLineSummary(content: unknown): string | null {
  const raw =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((b) =>
              typeof b === "object" && b !== null && "text" in b && typeof b.text === "string"
                ? b.text
                : "",
            )
            .join("\n")
        : "";
  const trimmed =
    beforeExternalContent(raw)
      .split("\n")
      .find((l) => l.trim().length > 0)
      ?.trim() ?? "";
  if (trimmed.length === 0) return null;
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed;
}

/**
 * Build the synthetic `is_error: true` `tool_result` content the loop
 * appends when the volume-cluster budget for `toolName` exhausts.
 * Branches the text on outcome mix — all-fail, mixed, all-success — so
 * the model gets actionable guidance instead of a generic stop signal.
 */
export function formatVolumeClusterContent(
  toolName: string,
  count: number,
  outcomes: ToolHistorySummary["outcomes"],
): string {
  const { successes, failures, failureReasons } = outcomes;
  const reasonText = failureReasons.length > 0 ? ` Reasons: ${failureReasons.join("; ")}.` : "";
  const prefix = `You have called \`${toolName}\` `;
  const stopRule =
    `Do NOT call \`${toolName}\` again this turn. ` +
    "Either reply to the user with what you have, ask a clarifying question, or use a different tool.";
  if (failures > 0 && successes === 0) {
    return (
      `${prefix}${count} times this turn and every attempt failed.${reasonText} ` + `${stopRule}`
    );
  }
  if (successes > 0 && failures === 0) {
    return `${prefix}${count} times this turn — ${successes} succeeded. ` + `${stopRule}`;
  }
  return (
    `${prefix}${count} times this turn — ${successes} succeeded, ${failures} failed.${reasonText} ` +
    `${stopRule}`
  );
}

/**
 * Decide whether a single tool_use block trips the volume-cluster budget
 * for its tool, given the prior+in-iteration count of same-tool blocks
 * already emitted this turn. Returns `null` when the budget is not yet
 * exhausted — the caller proceeds with normal handler dispatch.
 *
 * The trip count semantic is "tool_use blocks the model produced for T
 * this turn so far, including the one being decided." A budget of `B`
 * means the first `B` calls execute; the `(B+1)`th and beyond are
 * intercepted.
 */
export function classifyVolumeCluster(
  count: number,
  budget: number,
): { kind: "intercept"; count: number } | null {
  if (count > budget) return { kind: "intercept", count };
  return null;
}
