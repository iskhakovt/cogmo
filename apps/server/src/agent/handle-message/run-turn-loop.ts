import type { Logger } from "pino";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Durable } from "../../inngest/durable.js";
import { isRetriableProviderError } from "../../llm/fallback.js";
import type { StreamEvent } from "../../llm/types.js";
import {
  type DeliveryHandle,
  pushOrThrow,
  type StreamCoverage,
} from "../../transport/delivery-router.js";
import type {
  AgentLoopResult,
  StepRunner,
  StreamingAgentLoopParams,
  StreamingLoopOutcome,
} from "../loop.js";
import { synthesizeDegradedReply } from "../repair.js";
import { computeRetraction } from "../retraction.js";
import type { Service } from "../service.js";
import type { ToolRegistry } from "../tools.js";
import type { Transcript } from "../transcript.js";
import type { PrefixViolationPolicy } from "../transcript-head.js";
import { turnCacheIntent } from "../turn-cache-intent.js";
import { asNonRetriable } from "../turn-step-runner.js";
import { type SessionStream, sentPositions } from "./reply-deliveries.js";
import type { TurnModel } from "./resolve-turn-model.js";

export interface RunTurnLoopArgs {
  conversationId: string;
  turnModel: TurnModel;
  /** The turn's opened transcript, which the loop sends and appends to. */
  transcript: Transcript;
  /** The registry the loop dispatches on, whose definitions the transcript holds. */
  tools: ToolRegistry;
  service: Service;
  delivery: DeliveryHandle;
  /** The batch's least inbound (`batchCursors`); empty only for an empty batch. */
  firstInboundId: string;
  /** The turn's `turns` row, which each tool call's context names. */
  turnId: string;
  /**
   * Whether the turn has failed while its run lived (its `turns` status),
   * asked inside each `llm-iter<N>` step before it streams.
   */
  turnFailed: () => Promise<boolean>;
  /** What the in-turn head check does when a rebuilt request differs from its memo. */
  prefixViolation: PrefixViolationPolicy;
  turnLogger: Logger;
}

/** The sessions the turn streamed to, as `close-stream` recorded them. */
export interface StreamOutcome {
  /**
   * For each session the stream reached, the paths of the generated media its
   * handle reports it delivered mid-stream.
   */
  mediaSent: ReadonlyArray<{ sessionId: string; paths: ReadonlyArray<string> }>;
  /**
   * The sessions the stream covered: their handle carried the reply
   * ({@link StreamCoverage}) and closed cleanly. Final delivery reaches the rest.
   */
  coveredSessionIds: ReadonlyArray<string>;
}

/** The generated media a session's stream already sent. */
export function mediaSentTo(
  mediaSent: StreamOutcome["mediaSent"],
  sessionId: string,
): ReadonlyArray<string> {
  return mediaSent.find((sent) => sent.sessionId === sessionId)?.paths ?? [];
}

/**
 * Each session `close-stream` recorded, as final delivery reads it: its text
 * covered when the stream covered it, and its sent media as positions in
 * `media`, the reply's generated media paths in `replyMediaPaths`'s order.
 */
export function sessionStreams(
  stream: StreamOutcome,
  media: ReadonlyArray<string>,
): ReadonlyArray<SessionStream> {
  const sessionIds = R.unique([
    ...stream.mediaSent.map(({ sessionId }) => sessionId),
    ...stream.coveredSessionIds,
  ]);
  return sessionIds.map((sessionId) => ({
    sessionId,
    textCovered: stream.coveredSessionIds.includes(sessionId),
    mediaSent: sentPositions(media, mediaSentTo(stream.mediaSent, sessionId)),
  }));
}

/**
 * How the loop ended. `replied`: the loop produced the turn's reply.
 * `turn_failed`: the turn failed before an iteration streamed, so the loop
 * stopped and the turn has no reply to persist.
 */
export type TurnLoopOutcome =
  | {
      kind: "replied";
      /** The loop's result, a degraded turn's apology appended. */
      result: AgentLoopResult;
      stream: StreamOutcome;
    }
  | { kind: "turn_failed" };

/**
 * Run the agent loop, streaming to the delivery handle, and close the stream.
 * A loop failure aborts the stream and rethrows, translated into Inngest's
 * retry decision. A loop stopped by its failed turn closes the stream as
 * finished, with whatever it holds.
 *
 * Steps, in order: the loop's `llm-iter<N>` / `tool-iter<N>-<P>` / … steps,
 * `degraded-reply` (when the loop degraded), `close-stream`.
 */
export async function runTurnLoop(
  step: Durable,
  stepRun: StepRunner,
  runStreamingAgentLoop: (params: StreamingAgentLoopParams) => Promise<StreamingLoopOutcome>,
  args: RunTurnLoopArgs,
): Promise<TurnLoopOutcome> {
  const { turnModel, delivery, turnLogger, firstInboundId } = args;
  try {
    const looped = await runStreamingAgentLoop({
      provider: turnModel.provider,
      model: turnModel.model,
      transcript: args.transcript,
      tools: args.tools,
      service: args.service,
      // The number `computeBudget` reserved for output when it sized
      // the input budget (`resolveTurnModel`); reasoning shares it on models that
      // think by default. That reservation covers one iteration while
      // the loop caps every one, so a long tool-using turn can still
      // outgrow the window and degrade to `context_overflow`.
      maxTokens: turnModel.limits.maxOutputTokens,
      onEvent: (event: StreamEvent) => pushOrThrow(delivery, event),
      // Durable boundaries inside the loop: each streaming LLM
      // iteration runs in a `llm-iter<N>` step (tokens reach the
      // delivery layer live from inside the step body; a memoized
      // replay returns the cached iteration outcome without calling
      // the provider or re-emitting), and each `durable: true` tool
      // handler runs in a `tool-iter<N>-<P>` step. Handlers execute
      // *between* stream events, so wrapping preserves event
      // ordering. See design/crash-recovery.md → Durable LLM
      // iterations / Per-tool durability.
      stepRun,
      // Turn token for per-tool-call idempotency keys: the batch's least
      // inbound, fixed once the turn is admitted, so it survives
      // re-invocations and function retries. It names a retry, not an
      // effect: nothing dedups across batches. Empty only for a turn with
      // no inbound rows, which has nothing for a tool to duplicate.
      ...(firstInboundId !== "" && { turnKey: firstInboundId }),
      turnId: args.turnId,
      cache: turnCacheIntent(args.conversationId, "chat"),
      clearToolResults: turnModel.compaction.clearToolResults,
      turnFailed: args.turnFailed,
      site: "iteration",
      prefixViolation: args.prefixViolation,
      turnLogger,
    });
    // Awaited inside the `try`, so a failure in either arm aborts the stream.
    return await match(looped)
      .returnType<Promise<TurnLoopOutcome>>()
      .with({ kind: "turn_failed" }, async () => {
        await finishStream(step, delivery, turnLogger);
        return { kind: "turn_failed" };
      })
      .with({ kind: "finished" }, async ({ result: finished }) => {
        const result = finished.degraded
          ? await withDegradedReply(step, finished, finished.degraded, args)
          : finished;
        const stream = await finishStream(step, delivery, turnLogger);
        return { kind: "replied", result, stream };
      })
      .exhaustive();
  } catch (err) {
    // The loop's error decides the retry, so a failed abort is only logged.
    const aborted = await delivery.abort(err instanceof Error ? err.message : "Unknown error");
    if (aborted.isErr()) {
      turnLogger.warn({ err: aborted.error }, "stream delivery failed at abort");
    }
    // Translate provider classification into Inngest's retry decision.
    // 4xx that aren't 408/425/429 are deterministic client errors — the
    // same payload will fail every retry. Wrap in NonRetriableError so
    // Inngest fails the run on the first attempt instead of burning
    // ~6 minutes on retries before the onFailure handler can notify the
    // user. See design/crash-recovery.md.
    if (!isRetriableProviderError(err)) {
      throw asNonRetriable(err);
    }
    // Never wrap the error on this rethrow path. A permanently-failed
    // step surfaces here as Inngest's StepError (no `status`, so it
    // classifies as "retriable" above), and the engine's non-retriable
    // detection relies on the rethrown object keeping its identity and
    // serialized name — wrapping it would silently re-enable function
    // retries that instantly replay the memoized rejection.
    throw err;
  }
}

/**
 * Close the stream and record what it covered.
 *
 * A step, so the coverage is known on every later invocation. A session is
 * covered only on positive evidence: its handle carried the reply and closed
 * cleanly. A stream that failed at finish may have shown the user nothing
 * (append-only mode writes only at chunk boundaries and at finish), and a
 * handle opened after the iterations streamed elsewhere received nothing,
 * since replayed iterations re-emit nothing; the persisted reply owes those
 * sessions a final delivery.
 *
 * Step: `close-stream`.
 */
function finishStream(
  step: Durable,
  delivery: DeliveryHandle,
  turnLogger: Logger,
): Promise<StreamOutcome> {
  return step.run("close-stream", async () => {
    const finished = await delivery.finish();
    const failed = finished.match(
      (): ReadonlyArray<string> => [],
      ({ failures }) => {
        turnLogger.warn({ failures }, "stream delivery failed at finish");
        return failures.map((failure) => failure.sessionId);
      },
    );
    const coverage: ReadonlyArray<StreamCoverage> = delivery.streamCoverage();
    return {
      mediaSent: coverage.map(({ sessionId, mediaSent }) => ({ sessionId, paths: [...mediaSent] })),
      coveredSessionIds: coverage
        .filter(({ sessionId, carried }) => carried && !failed.includes(sessionId))
        .map(({ sessionId }) => sessionId),
    };
  });
}

/**
 * Class C / D degraded off-ramp. The loop exited because a repair budget
 * exhausted (or an immediate-degrade subtype tripped); the user-facing apology
 * is appended here so the streamed reply closes with a coherent message rather
 * than silence. See design/agent-resilience.md → Degraded reply.
 *
 * Step: `degraded-reply`.
 */
async function withDegradedReply(
  step: Durable,
  result: AgentLoopResult,
  degraded: NonNullable<AgentLoopResult["degraded"]>,
  args: Pick<RunTurnLoopArgs, "turnModel" | "transcript" | "delivery" | "turnLogger">,
): Promise<AgentLoopResult> {
  const { turnModel, delivery, turnLogger } = args;
  // Retraction computed OUTSIDE the step from `result.streamed` —
  // the loop derives that ledger from its durable iteration
  // outcomes, so it is identical on every invocation (a ledger of
  // live emissions would be empty on a replay whose iterations all
  // came from the step cache).
  const retraction = computeRetraction(result.streamed, result.newMessages, turnLogger);
  // One step owns the whole user-visible off-ramp: the synthesis LLM
  // call plus the retract/apology pushes. The synthesis is billable
  // and the pushes append to the user's live message, so both must
  // fire exactly once across the persist / delivery / notify
  // boundaries that follow — in the bare body they would re-fire on
  // every subsequent re-invocation. The
  // step returns the apology text, so replays persist the same
  // words the user saw. Plain `step.run`, not the `stepRun`
  // wrapper: synthesizeDegradedReply swallows provider failures
  // into the fixed fallback string internally, so no 4xx can
  // escape this body — the only escapable errors are delivery
  // pushes, which should keep normal step-retry semantics.
  const apology = await step.run("degraded-reply", async () => {
    // One LLM call, tools disabled, summarizes the failure in
    // user-facing terms (what was attempted, what went wrong, one
    // next step). Falls through to the fixed string on any
    // synthesis failure (timeout, refusal, provider outage). See
    // design/agent-resilience.md → Tools-free synthesis on
    // degrade.
    const { text } = await synthesizeDegradedReply({
      provider: turnModel.provider,
      model: result.model,
      // The prefix the loop's requests sent, read from the transcript
      // without recording a request.
      system: args.transcript.system,
      tools: args.transcript.tools,
      messages: result.messages,
      reason: degraded.reason,
      subtype: degraded.subtype,
      clearToolResults: turnModel.compaction.clearToolResults,
      log: turnLogger,
    });
    // Retract first. Output streamed before the degrade fired is
    // already on the user's screen (Telegram edits the live
    // message every ~500ms; the web adapter forwards every delta
    // as an SSE frame), and the loop drops the triggering
    // iteration from `newMessages` — so appending the apology to
    // it would leave the user reading a truncated fragment welded
    // to an apology that history doesn't contain. The retraction
    // names that iteration's output and nothing else: text and
    // tool calls from earlier iterations are persisted, so they
    // stay. Nothing to retract (nothing streamed, or an
    // iteration-cap degrade that persists every iteration) means
    // no event at all.
    if (retraction) {
      await pushOrThrow(delivery, { type: "retract", ...retraction });
    }
    await pushOrThrow(delivery, { type: "text_delta", text });
    return text;
  });
  return {
    ...result,
    text: apology,
    newMessages: [
      ...result.newMessages,
      { role: "assistant", content: [{ type: "text", text: apology }] },
    ],
  };
}
