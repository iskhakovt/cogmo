import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { Logger } from "pino";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Durable } from "../inngest/durable.js";
import { canonicalizeToolInputs, extractText } from "../llm/content.js";
import { ProviderProtocolError, ToolArgsCutOffError } from "../llm/errors.js";
import { RefusalError } from "../llm/fallback.js";
import type { LlmProvider } from "../llm/provider.js";
import type {
  CacheIntent,
  ChatOptions,
  ContentBlock,
  InputTransformation,
  Message,
  ResponseMeta,
  StopReason,
  StreamEvent,
  ToolResultClearing,
  ToolUseBlock,
  Usage,
} from "../llm/types.js";
import { sumUsage, ZERO_USAGE } from "../llm/usage.js";
import { canonicalJson, sha256 } from "../util/canonical-json.js";
import {
  closeIteration,
  decideIteration,
  type InterceptedCall,
  initialLoopControl,
  interceptCalls,
  type LoopControl,
  recordSent,
  type StreamedLedger,
  type VolumeNudge,
} from "./loop/control.js";
import { classifyStreamError, type DegradeSubtype, type RepairBudgets } from "./repair.js";
import { countServerMismatches } from "./server-mismatches.js";
import type { Service } from "./service.js";
import { fromToolStepResult, toToolStepResult } from "./tool-step-result.js";
import type { ToolCallContext, ToolOutcome, ToolRegistry, ToolSpec } from "./tools.js";
import type { Transcript } from "./transcript.js";
import {
  type LoopRequests,
  PrefixViolationError,
  type PrefixViolationPolicy,
  type RequestHead,
} from "./transcript-head.js";

const tracer = trace.getTracer("cogmo.agent");

/**
 * Wraps one durable unit of work in a step: the port's {@link Durable.run}.
 * The agent loop creates two kinds of steps through it: each streaming LLM
 * iteration (`llm-iter<N>`, returning an {@link LlmIterationOutcome}) and each
 * durable tool handler (`tool-iter<N>-<P>`, returning a `ToolStepResult`,
 * rejections included). Results are cached exactly-once across Inngest
 * re-invocations of the surrounding function; body errors propagate (Inngest
 * per-step retries fire first, then the error bubbles up — a cached failure
 * re-throws).
 *
 * Injected as a bare function, so the loop runs without an Inngest context
 * in tests. When undefined, all work runs directly and nothing is memoized.
 *
 * Contract: the resolved value of `fn` must survive a JSON round-trip
 * unchanged (Inngest stores step results as JSON). `JsonSafe` enforces it for
 * every type the compiler can see into; see design/crash-recovery.md →
 * State serialization for the `unknown` fields it can't.
 */
export type StepRunner = Durable["run"];

export interface AgentLoopParams {
  provider: LlmProvider;
  model: string;
  /**
   * The turn's opened transcript: the prefix and history every request sends.
   * The loop appends to it, and changes only a last message no request has
   * carried yet.
   */
  transcript: Transcript;
  /** The registry the loop dispatches on, whose definitions the transcript's prefix holds. */
  tools: ToolRegistry;
  service: Service;
  /**
   * Output cap for each LLM call, in tokens. Pass the model's resolved
   * `maxOutputTokens` so the ceiling matches what `computeBudget` already
   * reserved for output when sizing the input budget. It also has to
   * cover reasoning: adaptive thinking draws from the same allowance, so
   * a cap tuned for reply text alone truncates the reply on a turn that
   * thinks hard. Falls back to the provider's own default when unset.
   */
  maxTokens?: number;
  maxIterations?: number;
  /**
   * Optional durability wrapper. See `StepRunner`. When provided, the
   * streaming loop wraps each LLM iteration in a `llm-iter<N>` step, and
   * both loops wrap tools with `spec.durable === true` in a
   * `tool-iter<N>-<P>` step (`<N>` = iteration counter, `<P>` = position in
   * the iteration's tool_use sub-list — both SDK-local, stable across
   * Inngest replays).
   */
  stepRun?: StepRunner;
  /**
   * Opaque token identifying this turn, stable across every re-execution of
   * it. Combined with each tool call's coordinates into the
   * `ToolCallContext.idempotencyKey` side-effectful tools dedup on, so it
   * must come from durable state (a triggering inbound id, a run id) — never
   * a clock or a fresh uuid. Omit outside a retrying context; tools then get
   * no call context, and none may assume retry-dedup.
   */
  turnKey?: string;
  /** The chat turn the loop runs, handed to each tool call; null for a pipeline stage's turn. */
  turnId: string | null;
  /**
   * Per-invocation child logger with `runId` + `conversationId` bound. All
   * per-turn log emissions inside the loop route through it so downstream
   * consumers can join structured logs to `conversation/degraded` /
   * `conversation/errored` events by `runId` + `conversationId` without
   * per-emission field stuffing.
   */
  turnLogger: Logger;
}

export interface AgentLoopResult {
  /** Final assistant text response */
  text: string;
  /** Full message history including tool calls/results */
  messages: Message[];
  /** Messages produced this invocation (intermediate tool turns + final assistant). */
  newMessages: Message[];
  /**
   * Aggregated usage across all LLM calls. Cache reads and writes are summed
   * as subsets of the summed input, and present once any call reported them.
   */
  usage: Usage;
  /** Which model was used */
  model: string;
  /** Number of LLM calls made */
  iterations: number;
  /**
   * What the delivery layer was shown across the whole turn: every
   * `text_delta` concatenated and every `tool_start` id, in emission order —
   * including output from iterations whose content the loop dropped
   * (degrades) and from iterations replayed out of the Inngest step cache
   * (whose live emission happened in an earlier invocation of the same run).
   * The orchestrator diffs this against `newMessages` to retract
   * un-persisted output from the user's screen on a degraded turn. Derived
   * from the durable iteration outcomes, so it is identical on every Inngest
   * re-invocation — an orchestrator-side ledger of live emissions would come
   * back empty on a replay. Always empty for the non-streaming loop (nothing
   * was shown to anyone mid-turn).
   */
  streamed: { text: string; toolUseIds: ReadonlyArray<string> };
  /**
   * Class C / D degraded off-ramp. When present, the loop exited because a
   * repair budget exhausted, a subtype was immediate-degrade, or a
   * Class D loop-pathology fingerprint tripped — the orchestrator posts
   * a system-generated apology as the final assistant message rather
   * than `text`. `text` is `""` and `newMessages` carries the successfully
   * completed intermediate iterations, but not the failing iteration's
   * content nor a continuation prompt no kept reply follows. See
   * design/agent-resilience.md → Degraded reply.
   *
   * Class D trips set `subtype: "stuck_loop"` (consecutive) or
   * `"stuck_loop_cumulative"` (alternating-pattern). The iteration-cap
   * backstop has no classifier verdict and sets `subtype: null`;
   * `reason: "iteration_cap"` carries the distinguishing label.
   */
  degraded?: { reason: string; subtype: DegradeSubtype | null };
  /**
   * Set when the final reply stopped at the output cap (`max_tokens`) with
   * text worth keeping. It is persisted and delivered like any other, but
   * its last assistant message ends with a {@link truncationNotice} block —
   * streamed live and included in `text`. Callers that consume `text` as a
   * finished artifact must check this flag. Mutually exclusive with
   * `degraded`.
   */
  truncated?: true;
  /**
   * The requests the loop sent, which the transcript heads of its persisted
   * rows extend (design/prompt-caching.md → Head check). The non-streaming
   * loop, whose rows nothing persists, records none.
   */
  requests: LoopRequests;
}

/** The iteration cap: a loop that reaches it ends on the degraded off-ramp. */
export const DEFAULT_MAX_ITERATIONS = 20;

/**
 * Run the agentic loop: call LLM → execute tools → repeat until done.
 *
 * Each iteration calls the LLM. If the response contains tool_use blocks,
 * the tools are executed and results appended. The loop continues until
 * the LLM returns end_turn or max_tokens, or we hit the iteration limit.
 */
export async function runAgentLoop(params: AgentLoopParams): Promise<AgentLoopResult> {
  const {
    provider,
    model,
    transcript,
    tools,
    maxTokens,
    maxIterations = DEFAULT_MAX_ITERATIONS,
    turnLogger: log,
  } = params;
  assertDispatchesTranscriptTools(tools, transcript);
  const initialLength = transcript.openedLength;
  let totalUsage: Readonly<Usage> = ZERO_USAGE;
  let iterations = 0;
  let finalModel = model;

  while (iterations < maxIterations) {
    iterations++;

    const request = transcript.request();
    const chatParams: Parameters<LlmProvider["chat"]>[0] = {
      model,
      system: request.system,
      messages: [...request.messages],
      ...(maxTokens !== undefined && { maxTokens }),
    };
    if (request.tools.length > 0) {
      chatParams.tools = [...request.tools];
    }
    const response = await provider.chat(chatParams);

    finalModel = response.model;
    totalUsage = sumUsage(totalUsage, response.usage);

    // Append assistant response. The same canonical blocks are appended and
    // executed, so handlers see what the transcript records.
    const content = canonicalizeToolInputs(response.content);
    const history = transcript.messages.slice(initialLength);
    transcript.append({ role: "assistant", content });

    // Drive flow on content, not `stop_reason`. Models occasionally return a
    // tool_use block alongside `stop_reason: "end_turn"` / `"max_tokens"`; if
    // we keyed off `stopReason` we'd return without executing the tool and
    // persist an orphan tool_use that breaks every subsequent turn. The
    // Anthropic contract is "every tool_use must be answered by a
    // tool_result" — content presence is the only safe gate.
    const hasToolUse = content.some((b) => b.type === "tool_use");
    if (!hasToolUse) {
      return buildResult(
        transcript.messages,
        initialLength,
        totalUsage,
        finalModel,
        iterations,
        { text: "", toolUseIds: [] },
        unrecordedRequests(transcript.base, initialLength),
      );
    }

    // Volume-cluster intercept (Class D) and unknown tools, as in the
    // streaming variant. See design/agent-resilience.md → Volume cluster trigger.
    const { intercepted, nudges } = interceptCalls(history, content, tools, null);
    logVolumeNudges(log, nudges);
    const toolResults = await executeToolCalls(
      content,
      toolExecution(params, log),
      iterations,
      intercepted,
    );
    transcript.append({ role: "user", content: toolResults });

    log.debug({ iteration: iterations, toolCalls: toolResults.length }, "tool round complete");
  }

  log.warn({ maxIterations }, "agent loop hit iteration limit");
  return buildResult(
    transcript.messages,
    initialLength,
    totalUsage,
    finalModel,
    iterations,
    { text: "", toolUseIds: [] },
    unrecordedRequests(transcript.base, initialLength),
  );
}

/**
 * The loop's entry invariant: the registry it dispatches on defines exactly
 * the tools its transcript sends, compared canonically, so a call to a tool a
 * request offered reaches that tool's handler. Both come from one frozen
 * table; a mismatch is a bug in the caller.
 */
function assertDispatchesTranscriptTools(tools: ToolRegistry, transcript: Transcript): void {
  if (canonicalJson(tools.definitions()) !== canonicalJson(transcript.tools)) {
    throw new Error("the loop's tool registry doesn't define the tools its transcript sends");
  }
}

/** {@link AgentLoopResult.requests} for a loop that records no request heads. */
function unrecordedRequests(base: string, historyLength: number): LoopRequests {
  return { base, historyLength, sent: [], diverged: false, violatedAt: null };
}

// Stable identifier for one `tool_use` invocation: `iteration` is the
// agent-loop counter, `position` is the index in the iteration's
// `tool_use` sub-list (after filtering text/thinking blocks). Grouped
// in one object to make wrong-order swaps a type error at call sites.
interface ToolStepKey {
  iteration: number;
  position: number;
}

/**
 * Idempotency key for one tool call: the turn, the call's coordinates within
 * it, and a digest of what it asked for.
 *
 * The coordinates are load-bearing, and the reason is asymmetric. An
 * *infrastructure* re-execution — a lost step result, a replayed body — is by
 * construction the same `(iteration, position)`, because that pair is the step
 * id. A *model* retry is not: `tool-iter*` steps take no Inngest retries
 * precisely so that "a fresh tool_use from the model creates a fresh step,
 * which IS the retry" (see `handle-message`). Dropping the coordinates
 * collapses those two into one key, and the model's retry of a failed call
 * then replays the cached failure instead of running — silently disabling the
 * turn's only retry channel.
 *
 * The digest covers what the coordinates cannot: a re-delivery replays with an
 * empty step cache, the model re-decides, and a *different* call can land at
 * the same coordinate. Residual, accepted: a re-delivery that re-decides to a
 * different layout gives the same request a new key and can mint a duplicate.
 * That is the safe direction — a duplicate is visible, a swallowed retry is
 * not — and it needs a duplicate `inbound/ready`, where the swallowed retry
 * needs only a tool error.
 *
 * Digested over the arguments the handler will actually see: `normalizeInput`
 * runs the spec's own coerce-then-parse pipeline, so a stringified nested
 * argument or a field the schema drops doesn't fork the key. A spec without
 * one (skills, MCP) digests its raw payload, which can only mint a duplicate,
 * never collapse two distinct requests.
 *
 * `canonicalJson` is RFC 8785 and total — it absorbs cycles, non-finite
 * numbers, ill-formed strings and a throwing `toJSON` rather than propagating
 * out of the bare body and turning a valid call into an `is_error` result.
 * Same encoder the Class D iteration fingerprint hashes tool args with.
 */
export function toolCallKey(
  turnKey: string,
  stepKey: ToolStepKey,
  spec: ToolSpec,
  block: ToolUseBlock,
): string {
  let input: unknown = block.input;
  if (spec.normalizeInput) {
    try {
      input = spec.normalizeInput(block.input as Record<string, unknown>);
    } catch {
      // Arguments that don't validate: the handler is about to reject them,
      // so no side effect lands and the key is never consulted.
      input = block.input;
    }
  }
  const digest = sha256(`${block.name}\u0000${canonicalJson(input)}`).slice(0, 16);
  return `${turnKey}:i${stepKey.iteration}:p${stepKey.position}:${digest}`;
}

/** What every tool call of a turn runs against. */
interface ToolExecution {
  tools: ToolRegistry;
  service: Service;
  stepRun: StepRunner | undefined;
  turnKey: string | undefined;
  turnId: string | null;
  /** Never aborted: a step, once started, runs to its end. */
  signal: AbortSignal;
  log: Logger;
}

function toolExecution(params: AgentLoopParams, log: Logger): ToolExecution {
  return {
    tools: params.tools,
    service: params.service,
    stepRun: params.stepRun,
    turnKey: params.turnKey,
    turnId: params.turnId,
    signal: new AbortController().signal,
    log,
  };
}

interface PlannedCall {
  block: ToolUseBlock;
  spec: ToolSpec | null;
  stepKey: ToolStepKey;
  /** The position's result when it was intercepted, its handler never run. */
  intercepted: ContentBlock | null;
}

/** Logs each volume-cluster intercept of an iteration. */
function logVolumeNudges(log: Logger, nudges: ReadonlyArray<VolumeNudge>): void {
  for (const nudge of nudges) {
    log.warn(
      { event: "agent.repair", subtype: "volume_cluster", ...nudge },
      "agent loop class D volume-cluster intercept",
    );
  }
}

// Unknown tools short-circuit to an error result with no side effects, so
// they coalesce with safe runs.
function isSafeCall(entry: PlannedCall): boolean {
  return entry.spec === null || entry.spec.parallelSafe === true;
}

async function executeToolCalls(
  content: ContentBlock[],
  exec: ToolExecution,
  iteration: number,
  intercepted: ReadonlyArray<InterceptedCall>,
): Promise<ContentBlock[]> {
  const toolUseBlocks = content.filter((b) => b.type === "tool_use");
  if (toolUseBlocks.length === 0) return [];

  const interceptedAt = new Map(intercepted.map((call) => [call.position, call.result]));
  const planned: PlannedCall[] = toolUseBlocks.map((block, position) => ({
    block,
    spec: exec.tools.get(block.name) ?? null,
    stepKey: { iteration, position },
    intercepted: interceptedAt.get(position) ?? null,
  }));

  // Coalesce consecutive safe entries; unsafe entries stay as singletons so
  // [write_file(p), write_file(p)] still runs serially.
  const groups = R.reduce(
    planned,
    (acc, entry) => {
      const tail = acc.at(-1);
      // biome-ignore lint/style/noNonNullAssertion: tail non-empty by construction
      if (isSafeCall(entry) && tail !== undefined && isSafeCall(tail[0]!)) {
        tail.push(entry);
      } else {
        acc.push([entry]);
      }
      return acc;
    },
    [] as PlannedCall[][],
  );

  const results: ContentBlock[] = [];
  for (const group of groups) {
    const batch = await Promise.all(
      group.map(({ block, spec, stepKey, intercepted }) =>
        runOne(block, spec, exec, stepKey, intercepted),
      ),
    );
    results.push(...batch);
  }
  return results;
}

async function runOne(
  block: ToolUseBlock,
  spec: ToolSpec | null,
  exec: ToolExecution,
  stepKey: ToolStepKey,
  intercepted: ContentBlock | null,
): Promise<ContentBlock> {
  // An intercepted position short-circuits the handler: its synthetic
  // tool_result is already prepared, no span, no step.
  if (intercepted !== null) return intercepted;
  // `interceptCalls` intercepts every call to a tool the registry doesn't hold.
  if (!spec) throw new Error(`tool "${block.name}" has no spec and was not intercepted`);

  const { service, stepRun, turnKey, turnId, signal, log } = exec;
  return tracer.startActiveSpan(
    "tool.execute",
    { attributes: { "cogmo.tool.name": block.name } },
    async (span): Promise<ContentBlock> => {
      try {
        // Built inside the handler thunk, not in the bare body: the bare
        // body re-runs once per step boundary, and keying costs a coercion
        // walk, a Zod parse, a canonical clone and a hash over payloads that
        // reach hundreds of KB for `write_file`. Inside the thunk it runs
        // exactly when the handler does — never on a memoized replay. Only
        // durable tools get one; a non-durable handler re-runs per boundary by
        // design and has nothing to dedup against. Undefined without a turn
        // token (unit tests, loops outside Inngest) — no tool may assume dedup.
        const runHandler = (): Promise<ToolOutcome> => {
          const callCtx: ToolCallContext | undefined =
            turnKey !== undefined && spec.durable === true
              ? { idempotencyKey: toolCallKey(turnKey, stepKey, spec, block), signal, turnId }
              : undefined;
          return spec.handler(block.input as Record<string, unknown>, service, callCtx);
        };
        // Step id is SDK-local (iteration + filtered-tool-use position)
        // so the cache key is stable across Inngest replays even though
        // the provider's `tool_use_id` is not. Cached content may
        // semantically mismatch the current `tool_use` — see
        // design/crash-recovery.md → Per-tool durability. A rejection is
        // the step's result, not its failure, so it memoizes and replays
        // like a success.
        const outcome =
          spec.durable === true && stepRun
            ? fromToolStepResult(
                await stepRun<unknown>(
                  `tool-iter${stepKey.iteration}-${stepKey.position}`,
                  async () => toToolStepResult(await runHandler()),
                ),
              )
            : await runHandler();
        return outcome.match<ContentBlock>(
          (content) => ({ type: "tool_result", toolUseId: block.id, content }),
          (rejection) => {
            span.setAttribute("cogmo.tool.rejected", true);
            return {
              type: "tool_result",
              toolUseId: block.id,
              content: `Error: ${rejection.message}`,
              isError: true,
            };
          },
        );
      } catch (err) {
        // A throw is a bug — expected failures are rejections. The model
        // still gets an `is_error` tool_result, so the turn carries on and
        // Class D counts no progress. Also catches the failure a durable
        // `stepRun` re-throws on replay.
        const message = err instanceof Error ? err.message : String(err);
        log.error({ err, tool: block.name }, "tool handler threw");
        span.recordException(err instanceof Error ? err : new Error(message));
        span.setStatus({ code: SpanStatusCode.ERROR, message });
        span.setAttribute("cogmo.tool.error", true);
        return {
          type: "tool_result",
          toolUseId: block.id,
          content: `Error: ${message}`,
          isError: true,
        };
      } finally {
        span.end();
      }
    },
  );
}

function buildResult(
  messages: ReadonlyArray<Message>,
  initialLength: number,
  usage: Usage,
  model: string,
  iterations: number,
  streamed: StreamedLedger,
  requests: LoopRequests,
): AgentLoopResult {
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const text = lastAssistant ? extractText(lastAssistant.content) : "";

  // Defensive copy — don't leak the mutable internal array through the interface.
  // newMessages is guaranteed non-empty on the success path: the loop always
  // pushes at least one assistant message before reaching buildResult.
  return {
    text,
    messages: [...messages],
    newMessages: messages.slice(initialLength),
    usage,
    model,
    iterations,
    streamed: { text: streamed.text, toolUseIds: [...streamed.toolUseIds] },
    requests,
  };
}

/**
 * Build a degraded result for Class C / D off-ramp exits. The caller has
 * already dropped the failing iteration, so `newMessages` holds the completed
 * tool_use+tool_result pairs, and a continuation prompt only when a kept reply
 * follows it. One left at the tail answered nothing kept — the reply to it
 * was dropped, or the iteration cap ended the loop before any request carried
 * it — so it is dropped too, and the turn never ends on it. `messages` keeps
 * it: it is what the last request sent. The orchestrator overrides `text`
 * with the user-facing apology and appends a single assistant text block on
 * top of these messages; the loop itself doesn't manufacture the apology
 * text — that lives next to the channel-aware delivery code.
 */
function buildDegradedResult(
  messages: ReadonlyArray<Message>,
  initialLength: number,
  usage: Usage,
  model: string,
  iterations: number,
  reason: string,
  subtype: DegradeSubtype | null,
  streamed: StreamedLedger,
  requests: LoopRequests,
): AgentLoopResult {
  const kept = messages.slice(initialLength);
  const last = kept.at(-1);
  const endsOnContinuation =
    last?.role === "user" &&
    Array.isArray(last.content) &&
    last.content.some((b) => b.type === "text" && b.harness === "continuation");
  return {
    text: "",
    messages: [...messages],
    newMessages: endsOnContinuation ? kept.slice(0, -1) : kept,
    usage,
    model,
    iterations,
    streamed: { text: streamed.text, toolUseIds: [...streamed.toolUseIds] },
    degraded: { reason, subtype },
    requests,
  };
}

/**
 * Structured log shapes emitted on the agent-resilience path. Downstream
 * consumers (evolution failure-reflector, metrics) parse against these
 * variants:
 *
 * - `{ event: "agent.repair", subtype, instructions }` — Class C repair
 *   attempt; `subtype` is a non-null `ClassCSubtype`, `instructions.kind`
 *   names the repair (`continuation_prompt` | `stream_replay`).
 * - `{ event: "agent.degrade", reason, subtype }` — Class C degrade;
 *   `reason` mirrors the subtype label, `subtype` is non-null.
 * - `{ event: "agent.degrade", reason: "stuck_loop", subtype,
 *   consecutiveCount, cumulativeCount }` — Class D trip; `subtype` is
 *   `stuck_loop` or `stuck_loop_cumulative`; counts are for telemetry
 *   bucketing.
 * - `{ event: "agent.degrade", reason: "iteration_cap", subtype: null }`
 *   — backstop trigger; `subtype: null` distinguishes it from
 *   classifier-driven degrades.
 * - `{ event: "agent.truncated", maxTokens }` — the final reply stopped at
 *   the output cap and was kept with a truncation notice; `maxTokens` is
 *   the cap the loop requested (`null` when it left the provider default).
 *
 * Every emission uses `turnLogger` (bound `runId` + `conversationId`)
 * so the failure-reflector can join logs to `conversation/degraded`
 * events on those fields.
 */

// --- Streaming variant ---

export interface StreamingAgentLoopParams extends AgentLoopParams {
  onEvent: (event: StreamEvent) => Promise<void>;
  /**
   * Cache intent for the turn's transcript, sent on every iteration — each
   * iteration re-sends the one before it, extended. The in-step
   * non-streaming replay reuses the iteration's params and reads the same
   * cache. Omit for a transcript nothing will send again.
   */
  cache?: CacheIntent;
  /**
   * Strategy 1's edit intent, sent on every iteration and to the in-step
   * replay, so the provider clears between a turn's iterations as it does
   * across turns. The transcript the loop holds and returns is never cleared.
   */
  clearToolResults?: ToolResultClearing;
  /**
   * Asked at the start of every iteration, inside its `llm-iter<N>` step and
   * before the provider call: whether the turn has failed while its run
   * lived. When it answers true the iteration emits nothing and the loop ends
   * `turn_failed`. The step stores the verdict, so a replay reaches the same
   * one without asking again.
   */
  turnFailed?: () => Promise<boolean>;
  /**
   * Where the loop's requests come from, the `site` its server-reported
   * mismatches are counted under: `iteration` for a chat turn, `stage` for a
   * pipeline stage's turn.
   */
  site: "iteration" | "stage";
  /**
   * What the in-turn head check does when an iteration's request, as an
   * invocation rebuilds it, differs from the head its memo recorded: `reopen`
   * records it on {@link AgentLoopResult.requests} (`violatedAt`), `throw`
   * fails the loop with {@link PrefixViolationError}.
   */
  prefixViolation: PrefixViolationPolicy;
}

/**
 * How the streaming loop ended. `finished`: it ran to a result, a reply or a
 * degrade. `turn_failed`: the caller's `turnFailed` check held at the start of
 * an iteration, so the turn has no reply; only a loop given the check ends
 * this way.
 */
export type StreamingLoopOutcome =
  { kind: "finished"; result: AgentLoopResult } | { kind: "turn_failed" };

function finished(result: AgentLoopResult): StreamingLoopOutcome {
  return { kind: "finished", result };
}

/** What one live execution forwarded to `onEvent`, in order. */
interface EmittedLedger {
  /** Every `text_delta` forwarded, concatenated. */
  text: string;
  /** Every `tool_start` id forwarded. */
  toolUseIds: string[];
}

/**
 * JSON-serializable outcome of one streaming LLM iteration — the return
 * value of the `llm-iter<N>` durable step. It captures everything the rest
 * of the loop needs so that a memoized replay reproduces the iteration
 * bit-for-bit without calling the provider: the drained (possibly repaired)
 * content, and the ledger of what the live execution emitted to the
 * delivery layer (`emitted`), which rebuilds `AgentLoopResult.streamed`
 * identically on every Inngest re-invocation.
 */
type LlmIterationOutcome =
  | {
      kind: "drained";
      content: ContentBlock[];
      stopReason: StopReason;
      model: string;
      usage: Usage;
      /**
       * Which repair budget this iteration consumed — non-null when the
       * stream threw and the in-step non-streaming replay recovered it.
       * The loop (not the step body) decrements the budget, so replayed
       * invocations recompute identical budget state from the cache.
       */
      repaired: "stream_truncation" | null;
      emitted: EmittedLedger;
      /**
       * The head of the request the body sent. Optional, as is
       * `transformations`, because a memo written before heads lacks both;
       * absent means no head (design/prompt-caching.md → Head check →
       * Replay safety).
       */
      head?: RequestHead;
      /** What the provider reported changing in the request's input. */
      transformations?: InputTransformation[];
    }
  | {
      kind: "degrade";
      reason: string;
      subtype: DegradeSubtype;
      emitted: EmittedLedger;
      /** As on `drained`: optional for a memo written before heads. */
      head?: RequestHead;
    }
  /** The `turnFailed` check held: no provider call, nothing emitted. */
  | { kind: "turn_failed" };

/** An outcome of an iteration that reached the provider. */
export type SentIterationOutcome = Exclude<LlmIterationOutcome, { kind: "turn_failed" }>;

/** The id of the durable step that runs LLM iteration `iteration`, from 1. */
export function llmIterStepId(iteration: number): string {
  return `llm-iter${iteration}`;
}

/**
 * One LLM iteration: drain the stream and, on a stream error, run the
 * Class C classifier and (budget permitting) the non-streaming replay —
 * all inside the same durable boundary.
 *
 * The Class C path lives INSIDE this function on purpose. It executes as an
 * Inngest `step.run` body: a `ProviderProtocolError` or `RefusalError` that
 * escaped would fail the step, get blind-retried by Inngest (bypassing the
 * repair budgets), and finally surface to the loop wrapped in Inngest's own
 * step-failure error — `instanceof` classification outside the boundary
 * would never see the original class. Returning the classification as data
 * keeps the whole verdict replayable. Only Class A errors (network, 5xx —
 * where a blind retry is the correct treatment) are allowed to throw.
 *
 * `budgets` is read, never written — see the decrement at the call site.
 * `options.signal` cancels the stream and its replay; a stream that fails
 * once the signal aborted rethrows, so a cancel is never classified.
 */
export async function runLlmIteration(
  provider: LlmProvider,
  chatParams: Parameters<LlmProvider["chat"]>[0],
  onEvent: (event: StreamEvent) => Promise<void>,
  budgets: Readonly<RepairBudgets>,
  log: Logger,
  options?: ChatOptions,
): Promise<SentIterationOutcome> {
  const emitted: EmittedLedger = { text: "", toolUseIds: [] };
  const ledgered = async (event: StreamEvent): Promise<void> => {
    if (event.type === "text_delta") emitted.text += event.text;
    else if (event.type === "tool_start") emitted.toolUseIds.push(event.id);
    await onEvent(event);
  };
  try {
    const drained = await drainStream(provider, chatParams, ledgered, options);
    return { kind: "drained", ...drained, repaired: null, emitted };
  } catch (err) {
    if (options?.signal?.aborted === true) throw err;
    const outcome = classifyStreamError(err, budgets);
    if (!outcome) throw err;
    if (outcome.kind === "degrade") {
      log.warn(
        { event: "agent.degrade", reason: outcome.reason, subtype: outcome.subtype },
        "agent loop degraded (stream error)",
      );
      return { kind: "degrade", reason: outcome.reason, subtype: outcome.subtype, emitted };
    }
    // repair: stream_replay — one non-streaming retry of this iteration.
    // A Class A failure during the replay propagates as a step failure
    // into Inngest's per-step retries; a Class C failure (provider
    // protocol / refusal) maps to a degrade outcome with the matching
    // subtype rather than bubbling out as an `errored` conversation. See
    // design/agent-resilience.md → Per-subtype repair, stream-truncation
    // row.
    log.warn(
      {
        event: "agent.repair",
        subtype: outcome.subtype,
        instructions: { kind: outcome.instructions.kind },
      },
      "agent loop class C repair (stream replay)",
    );
    const replayResult = await applyStreamReplay(provider, chatParams, ledgered, options);
    if (replayResult.kind === "degrade") {
      log.warn(
        { event: "agent.degrade", reason: replayResult.reason, subtype: replayResult.subtype },
        "agent loop degraded (stream replay)",
      );
      return {
        kind: "degrade",
        reason: replayResult.reason,
        subtype: replayResult.subtype,
        emitted,
      };
    }
    return {
      kind: "drained",
      content: replayResult.content,
      stopReason: replayResult.stopReason,
      model: replayResult.model,
      usage: replayResult.usage,
      repaired: "stream_truncation",
      emitted,
      ...(replayResult.transformations && { transformations: replayResult.transformations }),
    };
  }
}

/**
 * Streaming agent loop: same logic as runAgentLoop, but streams events
 * to the caller via onEvent as they arrive from the LLM.
 *
 * Each LLM turn streams text_delta events. Tool calls are accumulated
 * from the stream, executed, and emitted as tool_result events.
 * Loops until end_turn/max_tokens or iteration limit, and ends `finished`;
 * a caller's `turnFailed` check can end it `turn_failed` instead.
 *
 * With `stepRun` provided, each iteration is a durable `llm-iter<N>`
 * boundary (see `runLlmIteration`): the drain and the stream-error Class C
 * path run inside the step body, and the loop's own control flow — budget
 * decrements, post-stream classification, Class D counters, the emission
 * ledger — is recomputed deterministically from the (possibly cached)
 * outcomes on every invocation.
 *
 * In-loop Class C handling: stream errors are classified inside the
 * iteration step (truncated tool-arg JSON → a single non-streaming replay;
 * refusal → degrade). Empty `end_turn` is classified post-stream out here
 * and triggers a single continuation-prompt retry; `max_tokens` answers a
 * cut-off tool call, marks a cut-off text reply, or degrades. See
 * `repair.ts` and `design/agent-resilience.md` → Class C.
 */
export async function runStreamingAgentLoop(
  params: StreamingAgentLoopParams,
): Promise<StreamingLoopOutcome> {
  const {
    provider,
    model,
    transcript,
    tools,
    onEvent,
    stepRun,
    maxTokens,
    cache,
    clearToolResults,
    turnFailed,
    site,
    prefixViolation,
    maxIterations = DEFAULT_MAX_ITERATIONS,
    turnLogger: log,
  } = params;
  assertDispatchesTranscriptTools(tools, transcript);
  const initialLength = transcript.openedLength;
  let totalUsage: Readonly<Usage> = ZERO_USAGE;
  // The loop's control state (repair budgets, Class D counters, the stream
  // ledger, the head chain), rebuilt every invocation from the durable
  // iteration outcomes, cached or live, through the pure functions of
  // `loop/control.ts`. The ledger is AgentLoopResult.streamed; the head chain
  // is each memo's head, which the in-turn check compares with the head of the
  // request the transcript records for it on this invocation.
  let control: LoopControl = initialLoopControl();
  let violatedAt: number | null = null;
  const requests = (): LoopRequests => ({
    base: transcript.base,
    historyLength: initialLength,
    sent: [...control.sent],
    diverged: control.diverged,
    violatedAt,
  });
  let iterations = 0;
  let finalModel = model;

  while (iterations < maxIterations) {
    iterations++;

    // Recorded in the bare body, so every invocation records the requests
    // the run sent, replayed iterations included.
    const request = transcript.request();
    const chatParams: Parameters<LlmProvider["chat"]>[0] = {
      model,
      system: request.system,
      messages: [...request.messages],
      ...(maxTokens !== undefined && { maxTokens }),
      ...(cache && { cache }),
      ...(clearToolResults && { clearToolResults }),
    };
    if (request.tools.length > 0) {
      chatParams.tools = [...request.tools];
    }

    // The whole iteration — stream drain plus the in-step Class C repair
    // path — runs inside one durable `llm-iter<N>` boundary. On an Inngest
    // re-invocation the cached outcome replays without calling the provider
    // and without re-emitting stream events; only Class A errors escape the
    // body and fail the step (Inngest's per-step retries own those). The
    // step id derives from the SDK-local iteration counter, which replays
    // deterministically because every input to the control flow below comes
    // from cached outcomes. The `turnFailed` check runs first in the same
    // body, so its verdict is memoized with the iteration it gates. The body
    // returns the head of the request it sends and counts what the provider
    // reported changing in it, so the count happens once, live.
    const budgets = control.budgets;
    const iterate = async (): Promise<LlmIterationOutcome> => {
      if (await turnFailed?.()) return { kind: "turn_failed" };
      const outcome = await runLlmIteration(provider, chatParams, onEvent, budgets, log);
      countServerMismatches(reportedTransformations(outcome), site);
      return { ...outcome, head: request.head };
    };
    const iterOutcome = stepRun
      ? await stepRun(llmIterStepId(iterations), iterate)
      : await iterate();

    if (iterOutcome.kind === "turn_failed") return { kind: "turn_failed" };

    // The in-turn head check: the memo's head against the request this
    // invocation rebuilt for the iteration.
    if (
      iterOutcome.head !== undefined &&
      !rebuiltMatches(request.head, iterOutcome.head, iterations, prefixViolation)
    ) {
      violatedAt ??= iterations;
    }
    const sent = {
      head: iterOutcome.head ?? { length: request.messages.length, digest: null },
      transformations: reportedTransformations(iterOutcome),
      emitted: iterOutcome.emitted,
    };

    if (iterOutcome.kind === "degrade") {
      control = recordSent(control, sent);
      return finished(
        buildDegradedResult(
          transcript.messages,
          initialLength,
          totalUsage,
          finalModel,
          iterations,
          iterOutcome.reason,
          iterOutcome.subtype,
          control.streamed,
          requests(),
        ),
      );
    }

    // Outside the step, so a cached outcome is canonical whatever key order
    // the step state returns it in.
    const iterationContent = canonicalizeToolInputs(iterOutcome.content);
    finalModel = iterOutcome.model;
    totalUsage = sumUsage(totalUsage, iterOutcome.usage);

    // Append assistant response to the transcript
    const history = transcript.messages.slice(initialLength);
    transcript.append({ role: "assistant", content: iterationContent });

    // The post-stream decision, driven by the cached outcome, so a replayed
    // invocation recomputes the state the live pass had: the replay's and the
    // repair's budget decrements, the classifier's verdict, and the calls
    // answered without running. The classifier runs before the tool-use gate,
    // so a call the output cap cut off is answered rather than dispatched.
    const decision = decideIteration(
      control,
      {
        ...sent,
        content: iterationContent,
        stopReason: iterOutcome.stopReason,
        repaired: iterOutcome.repaired,
      },
      history,
      tools,
    );
    control = decision.control;
    const { postStream, verdict } = decision;
    if (postStream.kind === "repair") {
      log.warn(
        {
          event: "agent.repair",
          subtype: postStream.subtype,
          instructions: { kind: postStream.instructions.kind },
        },
        "agent loop class C repair (post-stream)",
      );
    }

    if (verdict.kind === "degrade") {
      // The just-appended assistant message is the one that triggered the
      // degrade — discard it, unsent, so newMessages doesn't carry the failing
      // iteration's output. See design/agent-resilience.md → Persistence
      // boundary on a degraded turn.
      transcript.discardUnsent();
      log.warn(
        { event: "agent.degrade", reason: verdict.reason, subtype: verdict.subtype },
        "agent loop degraded (post-stream)",
      );
      return finished(
        buildDegradedResult(
          transcript.messages,
          initialLength,
          totalUsage,
          finalModel,
          iterations,
          verdict.reason,
          verdict.subtype,
          control.streamed,
          requests(),
        ),
      );
    }
    if (verdict.kind === "continue") {
      // Discard the just-appended empty assistant message, unsent — it has
      // no content the model can build on and would just confuse next
      // iteration's view of history. Then append the continuation
      // prompt, tagged harness-authored. It persists with the turn, since
      // the reply's thinking is bound to it, and follows a user row (see
      // design/context-management.md → Pair-Aware Compaction).
      transcript.discardUnsent();
      transcript.append(verdict.continuation);
      continue;
    }
    if (verdict.kind === "truncated") {
      // The reply stays — it has been on the user's screen since it
      // streamed — and gains a notice, live and in the persisted message.
      // Its own step for the same reason as `emit-tool-results-iter<N>`: in
      // the bare body the push would repeat once per remaining boundary.
      // The log follows the push so it counts delivered notices. The notice
      // derives from cached content, so every invocation appends the same
      // block, and the decision has already added it to the ledger.
      const { notice } = verdict;
      const emitNotice = async (): Promise<null> => {
        await onEvent({ type: "text_delta", text: notice });
        log.warn(
          { event: "agent.truncated", maxTokens: maxTokens ?? null },
          "agent loop reply truncated at the output cap",
        );
        return null;
      };
      if (stepRun) {
        await stepRun(`truncation-notice-iter${iterations}`, emitNotice);
      } else {
        await emitNotice();
      }
      transcript.amendUnsent([{ type: "text", text: notice, harness: "truncation_notice" }]);
      return finished({
        ...buildResult(
          transcript.messages,
          initialLength,
          totalUsage,
          finalModel,
          iterations,
          control.streamed,
          requests(),
        ),
        truncated: true,
      });
    }

    // Drive flow on content, not `stop_reason` — see runAgentLoop above.
    if (verdict.kind === "final") {
      return finished(
        buildResult(
          transcript.messages,
          initialLength,
          totalUsage,
          finalModel,
          iterations,
          control.streamed,
          requests(),
        ),
      );
    }

    // Volume-cluster intercept (Class D): a call to a tool past its
    // `invocationBudget` gets a synthetic `is_error: true` tool_result with
    // an outcome-aware nudge in place of running the handler, carrying the
    // call's id so the pairing invariant holds. The trigger is a repair:
    // the loop continues; if the model ignores the nudge and emits
    // identical args, the fingerprint catches it and degrades. See
    // design/agent-resilience.md → Volume cluster trigger.
    logVolumeNudges(log, verdict.nudges);

    // Execute tool calls, emit results, append to messages
    const toolResults = await executeToolCalls(
      iterationContent,
      toolExecution(params, log),
      iterations,
      verdict.intercepted,
    );

    // The iteration's tool_result events are emitted from their own durable
    // boundary. The bare-body continuation is the wrong place: under
    // Inngest's parallel-step orchestration (which any Promise.all of
    // durable tools triggers, and which then pins the whole run via
    // disableImmediateExecution), a targeted request executes only the
    // step body — the continuation runs solely in later, fully-memoized
    // invocations. A bare-body emission is therefore lost for durable
    // tools (their bodies ran in requests that never reached it) and
    // repeated once per re-invocation for non-durable tools (their
    // handlers re-run every time). Wrapping the pushes in a step makes the
    // emission itself exactly-once: live in the invocation that runs the
    // body, suppressed on every replay. For non-durable tools the emitted
    // content is the emitting invocation's execution — same accepted
    // drift as persistence.
    const emitToolResults = async (): Promise<null> => {
      for (const block of toolResults) {
        if (block.type === "tool_result") {
          const toolUse = iterationContent.find(
            (b): b is ToolUseBlock => b.type === "tool_use" && b.id === block.toolUseId,
          );
          const event: StreamEvent = {
            type: "tool_result",
            name: toolUse?.name ?? "unknown",
            output: block.content,
          };
          if (block.isError) event.isError = block.isError;
          await onEvent(event);
        }
      }
      return null;
    };
    if (stepRun) {
      await stepRun(`emit-tool-results-iter${iterations}`, emitToolResults);
    } else {
      await emitToolResults();
    }

    transcript.append({ role: "user", content: toolResults });

    log.debug(
      { iteration: iterations, toolCalls: toolResults.length },
      "streaming tool round complete",
    );

    // Class D loop-pathology trip. Computed AFTER tool execution so the
    // side-effect gate observes actual handler outcomes (a Zod-rejected
    // tool call is `isError: true` and contributes no side effect, so
    // runaway identical-malformed-args sequences trip Class D rather than
    // burning to the iteration cap). See design/agent-resilience.md → Class D.
    const toolUseBlocks = iterationContent.filter((b) => b.type === "tool_use");
    const close = closeIteration(control, toolUseBlocks, toolResults, tools);
    control = close.control;
    if (close.kind === "degrade") {
      log.warn(
        {
          event: "agent.degrade",
          reason: "stuck_loop",
          subtype: close.subtype,
          consecutiveCount: close.consecutiveCount,
          cumulativeCount: close.cumulativeCount,
        },
        "agent loop degraded (loop pathology)",
      );
      // Trip iteration's tool_use + tool_result pair triggered the degrade
      // and produced no observable side effect (that's what tripped the
      // gate); don't persist them. Design rule: the iteration that
      // triggered a degrade is not persisted (see
      // design/agent-resilience.md → Persistence boundary on a degraded
      // turn). Neither has been sent.
      transcript.discardUnsent(); // user (tool_results)
      transcript.discardUnsent(); // assistant (tool_use)
      return finished(
        buildDegradedResult(
          transcript.messages,
          initialLength,
          totalUsage,
          finalModel,
          iterations,
          "stuck_loop",
          close.subtype,
          control.streamed,
          requests(),
        ),
      );
    }
  }

  log.warn({ maxIterations }, "streaming agent loop hit iteration limit");
  log.warn(
    { event: "agent.degrade", reason: "iteration_cap", subtype: null },
    "agent loop degraded (iteration cap)",
  );
  return finished(
    buildDegradedResult(
      transcript.messages,
      initialLength,
      totalUsage,
      finalModel,
      iterations,
      "iteration_cap",
      null,
      control.streamed,
      requests(),
    ),
  );
}

interface DrainedStream {
  content: ContentBlock[];
  stopReason: StopReason;
  model: string;
  usage: Usage;
  transformations?: InputTransformation[];
}

/**
 * Drain the provider stream into reconstructed content blocks plus the
 * `done` frame's metadata. Extracted from the loop body so the
 * catch-on-throw classifier path stays tight. Errors propagate to the
 * caller; a throwing `onEvent` returns the stream, aborting the request.
 * A stream that breaks the frame contract (no `done`, or anything after it)
 * throws.
 */
async function drainStream(
  provider: LlmProvider,
  chatParams: Parameters<LlmProvider["chat"]>[0],
  onEvent: (event: StreamEvent) => Promise<void>,
  options: ChatOptions | undefined,
): Promise<DrainedStream> {
  const contentBlocks: ContentBlock[] = [];
  let currentText = "";
  let meta: ResponseMeta | undefined;

  for await (const event of options === undefined
    ? provider.chatStream(chatParams)
    : provider.chatStream(chatParams, options)) {
    if (meta !== undefined) {
      throw new Error(`${provider.name} stream sent a frame after its done frame`);
    }
    if (event.type === "done") {
      meta = event.meta;
      continue;
    }
    // Don't forward thinking events to the delivery layer — they're internal
    if (event.type !== "thinking_delta") {
      await onEvent(event);
    }

    if (event.type === "text_delta") {
      currentText += event.text;
    } else if (event.type === "thinking_delta") {
      // Flush any accumulated text before inserting thinking block
      if (currentText) {
        contentBlocks.push({ type: "text", text: currentText });
        currentText = "";
      }
      contentBlocks.push({
        type: "thinking",
        thinking: event.thinking,
        signature: event.signature,
      });
    } else if (event.type === "tool_start") {
      // Flush accumulated text as a block
      if (currentText) {
        contentBlocks.push({ type: "text", text: currentText });
        currentText = "";
      }
      contentBlocks.push({
        type: "tool_use",
        id: event.id,
        name: event.name,
        input: event.input,
      });
    }
  }

  // Flush remaining text
  if (currentText) {
    contentBlocks.push({ type: "text", text: currentText });
  }

  if (meta === undefined) throw new Error(`${provider.name} stream ended without a done frame`);
  return {
    content: contentBlocks,
    stopReason: meta.stopReason,
    model: meta.model,
    usage: meta.usage,
    ...(meta.inputTransformations && { transformations: meta.inputTransformations }),
  };
}

/**
 * Outcome of the non-streaming replay that recovers a stream-truncation
 * (`ProviderProtocolError`) iteration. The replay is itself a Class C
 * surface: it can raise another `ProviderProtocolError` (model still
 * can't emit clean tool-arg JSON) or a `RefusalError` (model refuses the
 * non-streaming retry). Both map to a `degrade` with the matching
 * subtype rather than propagating to the orchestrator's `errored`
 * off-ramp — we attempted the documented recovery and it didn't work.
 * Class A errors (network, 5xx, unknown failures) re-throw and resume
 * the normal Inngest retry path.
 */
type StreamReplayResult =
  | {
      kind: "success";
      content: ContentBlock[];
      stopReason: StopReason;
      model: string;
      usage: Usage;
      transformations?: InputTransformation[];
    }
  | { kind: "degrade"; subtype: DegradeSubtype; reason: string };

/**
 * Replay the just-failed streaming iteration as a single non-streaming
 * `chat()` call. Emits recovered `tool_use` blocks as `tool_start` events
 * so the streaming delivery sees the tool calls the failed stream never
 * surfaced (it threw mid-parse). Text deltas from the replay are NOT
 * re-emitted — a partial reply from the failed stream may already have
 * landed in the delivery layer and a second emission would double up.
 *
 * Class C errors on the replay degrade with the matching subtype; Class
 * A errors propagate.
 */
async function applyStreamReplay(
  provider: LlmProvider,
  chatParams: Parameters<LlmProvider["chat"]>[0],
  onEvent: (event: StreamEvent) => Promise<void>,
  options: ChatOptions | undefined,
): Promise<StreamReplayResult> {
  let replay: Awaited<ReturnType<LlmProvider["chat"]>>;
  try {
    replay =
      options === undefined
        ? await provider.chat(chatParams)
        : await provider.chat(chatParams, options);
  } catch (err) {
    if (options?.signal?.aborted === true) throw err;
    if (err instanceof ToolArgsCutOffError) {
      return {
        kind: "degrade",
        subtype: "max_tokens",
        reason: "non-streaming replay hit the output token limit during a tool call",
      };
    }
    if (err instanceof ProviderProtocolError) {
      return {
        kind: "degrade",
        subtype: "stream_truncation",
        reason: "non-streaming replay still could not parse tool-call arguments",
      };
    }
    if (err instanceof RefusalError) {
      return {
        kind: "degrade",
        subtype: "refusal",
        reason: "model refused the non-streaming replay",
      };
    }
    throw err;
  }

  for (const block of replay.content) {
    if (block.type === "tool_use") {
      await onEvent({
        type: "tool_start",
        id: block.id,
        name: block.name,
        input: block.input,
      });
    }
  }

  return {
    kind: "success",
    content: replay.content,
    stopReason: replay.stopReason,
    model: replay.model,
    usage: replay.usage,
    ...(replay.inputTransformations && { transformations: replay.inputTransformations }),
  };
}

/**
 * The in-turn head check (design/prompt-caching.md → Head check): whether
 * `rebuilt`, the head of the request this invocation rebuilt for `iteration`,
 * is the head the iteration's memo recorded. On the invocation that ran the
 * step body they are one request; on a replay a difference means the loop
 * rebuilt input the provider never saw. Under `throw` a difference throws
 * {@link PrefixViolationError}; under `reopen` it returns false.
 */
function rebuiltMatches(
  rebuilt: RequestHead,
  memoized: RequestHead,
  iteration: number,
  policy: PrefixViolationPolicy,
): boolean {
  if (rebuilt.length === memoized.length && rebuilt.digest === memoized.digest) return true;
  return match(policy)
    .with("reopen", () => false)
    .with("throw", () => {
      throw new PrefixViolationError(
        `iteration ${iteration}'s request, rebuilt on this invocation, no longer has the head its memo recorded`,
      );
    })
    .exhaustive();
}

/**
 * What the provider reported changing in an iteration's request. A stream that
 * failed into a degrade reported nothing the adapter could surface.
 */
export function reportedTransformations(
  outcome: SentIterationOutcome,
): ReadonlyArray<InputTransformation> {
  return match(outcome)
    .with({ kind: "drained" }, ({ transformations }) => transformations ?? [])
    .with({ kind: "degrade" }, () => [])
    .exhaustive();
}
