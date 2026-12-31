/**
 * A turn's loop in memory, for tests that need one without a database or a
 * workflow: each request through `runLlmIteration`, each decision through
 * `loop/control.ts`, tool calls run one after another in this process. It
 * stores nothing and retries nothing. Its results are what a test compares
 * rows with, or measures against a live provider.
 */

import type { Logger } from "pino";
import { match } from "ts-pattern";
import { withoutTrailingContinuation } from "../agent/handle-message/replay-turn-ending.js";
import {
  closeIteration,
  decideIteration,
  type InterceptedCall,
  initialLoopControl,
  type LoopControl,
  type ReplayedToolResult,
  recordSent,
  type StreamedLedger,
} from "../agent/loop/control.js";
import {
  DEFAULT_MAX_ITERATIONS,
  reportedTransformations,
  runLlmIteration,
  type SentIterationOutcome,
} from "../agent/loop.js";
import type { DegradeSubtype } from "../agent/repair.js";
import type { Service } from "../agent/service.js";
import type { ToolRegistry } from "../agent/tools.js";
import type { Transcript } from "../agent/transcript.js";
import type { LoopRequests } from "../agent/transcript-head.js";
import { canonicalizeToolInputs, extractText } from "../llm/content.js";
import type { LlmProvider } from "../llm/provider.js";
import type {
  CacheIntent,
  ContentBlock,
  Message,
  StreamEvent,
  ToolResultBlock,
  ToolResultClearing,
  Usage,
} from "../llm/types.js";
import { sumUsage, ZERO_USAGE } from "../llm/usage.js";
import { expectDefined } from "./assertions.js";

export interface TurnLoopParams {
  provider: LlmProvider;
  model: string;
  /** The transcript the loop sends and appends to. */
  transcript: Transcript;
  tools: ToolRegistry;
  service: Service;
  turnLogger: Logger;
  maxTokens?: number;
  maxIterations?: number;
  cache?: CacheIntent;
  clearToolResults?: ToolResultClearing;
  /** Each iteration's stream events, each call's result and the truncation notice. */
  onEvent?: (event: StreamEvent) => Promise<void>;
}

export interface TurnLoopResult {
  /** The last assistant message's text; empty on a degraded ending. */
  text: string;
  /** Every message the last request could have carried, the view first. */
  messages: Message[];
  /** What the turn persists ahead of an apology. */
  newMessages: Message[];
  usage: Usage;
  model: string;
  iterations: number;
  streamed: StreamedLedger;
  degraded?: { reason: string; subtype: DegradeSubtype | null };
  truncated?: true;
  requests: LoopRequests;
}

type Ending =
  | { kind: "reply"; truncated: boolean }
  | { kind: "degraded"; reason: string; subtype: DegradeSubtype | null };

/** Run the loop to its reply or its degraded ending. */
export async function runTurnLoop(params: TurnLoopParams): Promise<TurnLoopResult> {
  const { provider, model, transcript, tools, maxIterations = DEFAULT_MAX_ITERATIONS } = params;
  const historyLength = transcript.messages.length;
  const appended = (): Message[] => transcript.messages.slice(historyLength);
  let control: LoopControl = initialLoopControl();
  let usage: Usage = ZERO_USAGE;
  let answeredBy = model;
  let iterations = 0;

  const finish = (ending: Ending): TurnLoopResult => {
    const messages = [...transcript.messages];
    const base = {
      messages,
      usage,
      model: answeredBy,
      iterations,
      streamed: control.streamed,
      requests: {
        base: transcript.base,
        historyLength,
        sent: control.sent,
        diverged: control.diverged,
        violatedAt: null,
      },
    };
    return match(ending)
      .returnType<TurnLoopResult>()
      .with({ kind: "reply" }, ({ truncated }) => ({
        ...base,
        text: extractText(messages.at(-1)?.content ?? ""),
        newMessages: appended(),
        ...(truncated && { truncated: true }),
      }))
      .with({ kind: "degraded" }, ({ reason, subtype }) => ({
        ...base,
        text: "",
        newMessages: [...withoutTrailingContinuation(appended())],
        degraded: { reason, subtype },
      }))
      .exhaustive();
  };

  while (iterations < maxIterations) {
    iterations++;
    const request = transcript.request();
    const outcome: SentIterationOutcome = await runLlmIteration(
      provider,
      {
        model,
        system: request.system,
        messages: [...request.messages],
        ...(params.maxTokens !== undefined && { maxTokens: params.maxTokens }),
        ...(params.cache && { cache: params.cache }),
        ...(params.clearToolResults && { clearToolResults: params.clearToolResults }),
        ...(request.tools.length > 0 && { tools: [...request.tools] }),
      },
      params.onEvent ?? (async () => {}),
      control.budgets,
      params.turnLogger,
    );
    const sent = {
      head: request.head,
      transformations: reportedTransformations(outcome),
      emitted: outcome.emitted,
    };
    if (outcome.kind === "degrade") {
      control = recordSent(control, sent);
      return finish({ kind: "degraded", reason: outcome.reason, subtype: outcome.subtype });
    }
    const content = canonicalizeToolInputs(outcome.content);
    answeredBy = outcome.model;
    usage = sumUsage(usage, outcome.usage);
    const decision = decideIteration(
      control,
      { ...sent, content, stopReason: outcome.stopReason, repaired: outcome.repaired },
      appended(),
      tools,
    );
    control = decision.control;

    const ending = await match(decision.verdict)
      .returnType<Promise<Ending | null>>()
      .with({ kind: "degrade" }, async ({ reason, subtype }) => ({
        kind: "degraded",
        reason,
        subtype,
      }))
      .with({ kind: "continue" }, async ({ continuation }) => {
        transcript.append(continuation);
        return null;
      })
      .with({ kind: "truncated" }, async ({ notice }) => {
        await params.onEvent?.({ type: "text_delta", text: notice });
        transcript.append({
          role: "assistant",
          content: [...content, { type: "text", text: notice, harness: "truncation_notice" }],
        });
        return { kind: "reply", truncated: true };
      })
      .with({ kind: "final" }, async () => {
        transcript.append({ role: "assistant", content });
        return { kind: "reply", truncated: false };
      })
      .with({ kind: "tools" }, async ({ intercepted }) => {
        const results = await runCalls(params, content, iterations, intercepted);
        const toolUses = content.filter((b) => b.type === "tool_use");
        for (const [position, result] of results.entries()) {
          await params.onEvent?.({
            type: "tool_result",
            name: expectDefined(toolUses[position], "the call a result answers").name,
            output: extractText(result.content),
            ...(result.isError === true && { isError: true }),
          });
        }
        const close = closeIteration(control, toolUses, results.map(storedResult), tools);
        control = close.control;
        // The pair that trips Class D is not kept.
        if (close.kind === "degrade") {
          return { kind: "degraded", reason: "stuck_loop", subtype: close.subtype };
        }
        transcript.append({ role: "assistant", content });
        transcript.append({ role: "user", content: results });
        return null;
      })
      .exhaustive();
    if (ending !== null) return finish(ending);
  }
  return finish({ kind: "degraded", reason: "iteration_cap", subtype: null });
}

/** The row a turn stores for the call at `position`, answered with `result`. */
function storedResult(result: ToolResultBlock, position: number): ReplayedToolResult {
  const content = extractText(result.content);
  return {
    position,
    status: "settled",
    outcome:
      result.isError === true
        ? { kind: "error", message: content.replace(/^Error: /, "") }
        : { kind: "ok", content },
  };
}

/** One result per call, in position order: an intercepted position's own, else its handler's. */
async function runCalls(
  params: TurnLoopParams,
  content: ReadonlyArray<ContentBlock>,
  iteration: number,
  intercepted: ReadonlyArray<InterceptedCall>,
): Promise<ToolResultBlock[]> {
  const results: ToolResultBlock[] = [];
  for (const [position, block] of content.filter((b) => b.type === "tool_use").entries()) {
    const answered = intercepted.find((call) => call.position === position);
    if (answered !== undefined) {
      results.push(answered.result);
      continue;
    }
    const spec = params.tools.get(block.name);
    if (spec === undefined) throw new Error(`no tool ${block.name}: its call is intercepted`);
    results.push(
      await spec
        .handler(block.input as Record<string, unknown>, params.service, {
          idempotencyKey: `test:i${iteration}:p${position}`,
          signal: new AbortController().signal,
          turnId: "test-turn",
          conversationId: "test-conversation",
          attempt: { iteration, position, lease: 1 },
        })
        .then((outcome) =>
          outcome.match<ToolResultBlock>(
            (text) => ({ type: "tool_result", toolUseId: block.id, content: text }),
            ({ message }) => errorResult(block.id, message),
          ),
        )
        .catch((error: unknown) =>
          errorResult(block.id, error instanceof Error ? error.message : String(error)),
        ),
    );
  }
  return results;
}

function errorResult(toolUseId: string, message: string): ToolResultBlock {
  return { type: "tool_result", toolUseId, content: `Error: ${message}`, isError: true };
}
