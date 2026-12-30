import type { Logger } from "pino";
import { match } from "ts-pattern";
import { ProviderProtocolError, ToolArgsCutOffError } from "../llm/errors.js";
import { RefusalError } from "../llm/fallback.js";
import type { LlmProvider } from "../llm/provider.js";
import type {
  ChatOptions,
  ContentBlock,
  InputTransformation,
  ResponseMeta,
  StopReason,
  StreamEvent,
  ToolUseBlock,
  Usage,
} from "../llm/types.js";
import { canonicalJson, sha256 } from "../util/canonical-json.js";
import { classifyStreamError, type DegradeSubtype, type RepairBudgets } from "./repair.js";
import type { ToolSpec } from "./tools.js";

/** The iteration cap: a loop that reaches it ends on the degraded off-ramp. */
export const DEFAULT_MAX_ITERATIONS = 20;

// Where one `tool_use` sits in its turn: `iteration` is the agent-loop
// counter, `position` is the index in the iteration's `tool_use` sub-list
// (after filtering text/thinking blocks). Grouped in one object to make
// wrong-order swaps a type error at call sites.
interface ToolCallPosition {
  iteration: number;
  position: number;
}

/**
 * Idempotency key for one tool call: the turn, the call's coordinates within
 * it, and a digest of what it asked for.
 *
 * The coordinates are load-bearing. A re-run of the same call, an activity's
 * retry, keeps its `(iteration, position)`. The model's own retry of a failed
 * call is a new `tool_use` in a later iteration, and must run: without the
 * coordinates both would share one key, and the model's retry would return
 * the failure recorded for the first call.
 *
 * The digest covers what the coordinates cannot: where the model decides
 * again, a different call can land at the same coordinates. Residual,
 * accepted: the same request re-decided into another layout gets a new key
 * and can run twice. That is the safe direction, since a duplicate is visible
 * and a swallowed retry is not.
 *
 * Digested over the arguments the handler will actually see: `normalizeInput`
 * runs the spec's own coerce-then-parse pipeline, so a stringified nested
 * argument or a field the schema drops doesn't fork the key. A spec without
 * one (skills, MCP) digests its raw payload, which can only mint a duplicate,
 * never collapse two distinct requests.
 *
 * `canonicalJson` is RFC 8785 and total — it absorbs cycles, non-finite
 * numbers, ill-formed strings and a throwing `toJSON` rather than failing a
 * valid call.
 * Same encoder the Class D iteration fingerprint hashes tool args with.
 */
export function toolCallKey(
  turnKey: string,
  at: ToolCallPosition,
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
  return `${turnKey}:i${at.iteration}:p${at.position}:${digest}`;
}

/**
 * Structured log shapes emitted on the agent-resilience path. Downstream
 * consumers (metrics, the proposed failure-reflector) parse against these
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
 * - `{ event: "agent.degrade", reason: "iteration_cap", subtype: null }` —
 *   the turn ran out of iterations.
 * - `{ event: "agent.truncated", maxTokens }` — the final reply stopped at
 *   the output cap and was kept with a truncation notice; `maxTokens` is
 *   the cap the request sent.
 *
 * Every emission uses the attempt's `turnLogger` (bound `turnId`,
 * `conversationId` and `iteration`), so logs join to the
 * turn's rows.
 */

/** What the iteration forwarded to `onEvent`, in order. */
interface EmittedLedger {
  /** Every `text_delta` forwarded, concatenated. */
  text: string;
  /** Every `tool_start` id forwarded. */
  toolUseIds: string[];
}

/**
 * What one LLM iteration's requests came to: the drained (possibly replayed)
 * response, or a stream error that degrades the turn, each with what the
 * iteration emitted to the delivery layer.
 */
export type SentIterationOutcome =
  | {
      kind: "drained";
      content: ContentBlock[];
      stopReason: StopReason;
      model: string;
      usage: Usage;
      /**
       * The repair budget the iteration consumed: non-null when the stream
       * threw and the non-streaming replay recovered it. The caller spends it
       * (`decideIteration`).
       */
      repaired: "stream_truncation" | null;
      emitted: EmittedLedger;
      /** What the provider reported changing in the request's input. */
      transformations?: InputTransformation[];
    }
  | {
      kind: "degrade";
      reason: string;
      subtype: DegradeSubtype;
      emitted: EmittedLedger;
    };

/**
 * One LLM iteration: drain the stream and, on a stream error, run the
 * Class C classifier and (budget permitting) the non-streaming replay.
 *
 * A `ProviderProtocolError` or `RefusalError` comes back as data: thrown, it
 * would fail the activity attempt and be retried blind, past the repair
 * budgets. Any other error throws: a network failure or a 5xx, which a retry
 * may clear (Class A).
 *
 * `budgets` is read, never written; the caller spends what the outcome says.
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
    // A Class A failure during the replay throws, as the stream's does; a
    // Class C failure (provider protocol / refusal) maps to a degrade
    // outcome with the matching subtype rather than failing the turn. See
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

interface DrainedStream {
  content: ContentBlock[];
  stopReason: StopReason;
  model: string;
  usage: Usage;
  transformations?: InputTransformation[];
}

/**
 * Drain the provider stream into reconstructed content blocks plus the
 * `done` frame's metadata. Errors propagate to the caller; a throwing `onEvent` returns the stream, aborting the request.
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
 * subtype rather than failing the turn — we attempted the documented
 * recovery and it didn't work.
 * Class A errors (network, 5xx, unknown failures) re-throw.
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
