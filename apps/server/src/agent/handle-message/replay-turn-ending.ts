/**
 * How a turn's loop ended, read from its stored iterations and tool results
 * (design/turn-workflow.md → The ending): the messages the loop appended and
 * kept, and its control state, the head chain and streamed ledger included.
 */

import * as R from "remeda";
import { isMatching, match, P } from "ts-pattern";
import { extractText } from "../../llm/content.js";
import type { Message, Usage } from "../../llm/types.js";
import { sumUsage, ZERO_USAGE } from "../../llm/usage.js";
import { extractGeneratedDocuments, extractGeneratedImages } from "../extract-images.js";
import { type LoopControl, recordSent, replayLoopControl } from "../loop/control.js";
import type {
  FrozenTurnInputsValue,
  TurnDegradeReasonValue,
  TurnIterationOutcomeValue,
} from "../store/schema.js";
import type { TurnIterationWithResults } from "../store/turn-iterations.js";
import { ToolRegistry } from "../tools.js";
import { bindFrozenTools } from "../turn-tools.js";

type DrainedOutcome = Extract<TurnIterationOutcomeValue, { kind: "drained" }>;
type PartialOutcome = Extract<TurnIterationOutcomeValue, { kind: "partial" }>;

/**
 * How the loop ended: on a reply (`final`), on a reply cut at the output cap
 * (`truncated`), or on the degraded off-ramp at `iteration`, whose apology
 * `degradedReply` writes once.
 */
export type TurnEnding =
  | { kind: "final" }
  | { kind: "truncated" }
  | { kind: "degraded"; iteration: number; reason: TurnDegradeReasonValue; apology: string | null };

export interface ReplayedTurn {
  ending: TurnEnding;
  /** Every message the loop appended after the view, a degraded ending's trailing continuation included. */
  appended: ReadonlyArray<Message>;
  /** What the turn persists ahead of an apology: `appended`, without a continuation no kept reply follows. */
  kept: ReadonlyArray<Message>;
  control: LoopControl;
  /** The drained responses' usage, summed. */
  usage: Usage;
  /** The last drained response's model; null when none drained. */
  model: string | null;
  /** The model calls the loop made: every iteration but the cap's row. */
  iterations: number;
}

/**
 * The turn's end from its iterations, 1 to k in order. The last ends the
 * loop: `completed` with a reply (no tool call, no continuation), `degraded`
 * by a stuck loop (its pair left out), or `degraded` on a `partial` outcome
 * (a post-stream or stream-error degrade, or the cap's row), whose emitted
 * text and head join the ledger and the chain. A loop that has not ended, or
 * rows outside `replayLoopControl`'s contract, throw.
 */
export function replayTurnEnding(
  rows: ReadonlyArray<TurnIterationWithResults>,
  tools: Pick<ToolRegistry, "get">,
): ReplayedTurn {
  const end = loopEnd(rows);
  const replay = replayLoopControl(end.used, tools);
  // `replayLoopControl` accepted every used row, so each holds a drained response.
  const drained = end.used.map(({ iteration }) => drainedOf(iteration));
  const control = end.partial === null ? replay.control : withPartial(replay.control, end.partial);
  const kept = match(end.ending)
    .with({ kind: "degraded" }, () => withoutTrailingContinuation(replay.messages))
    .with({ kind: P.union("final", "truncated") }, () => replay.messages)
    .exhaustive();

  return {
    ending: end.ending,
    appended: replay.messages,
    kept,
    control,
    usage: drained.reduce<Usage>(
      (total, { usage }) => sumUsage(total, storedUsage(usage)),
      ZERO_USAGE,
    ),
    model: drained.at(-1)?.model ?? null,
    iterations: rows.filter(({ iteration }) => !isCapRow(iteration)).length,
  };
}

/** How the loop ended, from its last iteration: {@link replayTurnEnding}'s `ending`. */
export function readTurnEnding(rows: ReadonlyArray<TurnIterationWithResults>): TurnEnding {
  return loopEnd(rows).ending;
}

/**
 * The loop's ending, the rows whose responses it kept or tripped on, and the
 * `partial` outcome of a last iteration that drained none.
 */
function loopEnd(rows: ReadonlyArray<TurnIterationWithResults>): {
  ending: TurnEnding;
  used: ReadonlyArray<TurnIterationWithResults>;
  partial: PartialOutcome | null;
} {
  const last = rows.at(-1);
  if (last === undefined) throw new Error("replayTurnEnding: the turn has no iteration");
  const n = last.iteration.iteration;
  const notEnded = (why: string): never => {
    throw new Error(`replayTurnEnding: iteration ${n} ${why}, so the loop has not ended`);
  };
  return match(last.iteration)
    .returnType<{
      ending: TurnEnding;
      used: ReadonlyArray<TurnIterationWithResults>;
      partial: PartialOutcome | null;
    }>()
    .with({ status: "completed" }, ({ outcome }) => ({
      ending: replyEnding(outcome) ?? notEnded("is a tool round or a continuation"),
      used: rows,
      partial: null,
    }))
    .with(
      {
        status: "degraded",
        degradeReason: P.union("stuck_loop", "stuck_loop_cumulative"),
        outcome: { kind: "drained" },
      },
      ({ degradeReason, apology }) => ({
        ending: { kind: "degraded", iteration: n, reason: degradeReason, apology },
        used: rows,
        partial: null,
      }),
    )
    .with(
      { status: "degraded", outcome: { kind: "partial" } },
      ({ degradeReason, apology, outcome }) => ({
        ending: { kind: "degraded", iteration: n, reason: degradeReason, apology },
        used: rows.slice(0, -1),
        partial: outcome,
      }),
    )
    .with({ status: "degraded" }, ({ degradeReason }) =>
      notEnded(`is degraded (${degradeReason}) with a drained outcome`),
    )
    .with({ status: P.union("open", "awaiting_tools", "interrupted", "failed") }, ({ status }) =>
      notEnded(`is ${status}`),
    )
    .exhaustive();
}

/** The registry a turn's rows replay against: its frozen specs, no handlers. */
export function frozenTools(inputs: Pick<FrozenTurnInputsValue, "toolTable">): ToolRegistry {
  return bindFrozenTools(inputs.toolTable, new ToolRegistry());
}

/** The object paths of the generated media the turn's kept messages hold, which final delivery owes. */
export function replyMediaPaths(replayed: Pick<ReplayedTurn, "kept">): ReadonlyArray<string> {
  return [
    ...extractGeneratedImages(replayed.kept),
    ...extractGeneratedDocuments(replayed.kept),
  ].map(({ path }) => path);
}

/**
 * Whether the turn's stream showed exactly the text and tool calls the turn
 * keeps: the streamed ledger's text equals the kept assistant text, and no
 * streamed call is dropped. Else the stream showed text the reply doesn't hold
 * (a stream replay's suppressed deltas, a degraded iteration's output, which
 * `degradedReply` takes back), and no session's stream covers the reply's text
 * (design/turn-workflow.md → Streaming and delivery).
 *
 * Calls are counted per id: a provider may repeat an id across iterations, and
 * the ledger holds ids alone, with no iteration, so a call is dropped when the
 * stream showed its id more often than the kept messages hold it.
 */
export function streamShowsKept(replayed: Pick<ReplayedTurn, "control" | "kept">): boolean {
  const assistant = replayed.kept.filter((m) => m.role === "assistant");
  const keptText = assistant.map((m) => extractText(m.content)).join("");
  const keptCalls = R.countBy(
    assistant.flatMap((m) =>
      typeof m.content === "string"
        ? []
        : m.content.filter((b) => b.type === "tool_use").map((b) => b.id),
    ),
    (id) => id,
  );
  const { streamed } = replayed.control;
  const streamedCalls = R.countBy(streamed.toolUseIds, (id) => id);
  return (
    streamed.text === keptText &&
    Object.entries(streamedCalls).every(([id, count]) => count <= (keptCalls[id] ?? 0))
  );
}

/** The reply text the turn persists: the apology on a degraded ending, else the last assistant message's text. */
export function replyText(
  replayed: Pick<ReplayedTurn, "ending" | "kept">,
  apology: string | null,
): string {
  return match(replayed.ending)
    .with({ kind: "degraded" }, () => apology ?? "")
    .with({ kind: P.union("final", "truncated") }, () => {
      const lastAssistant = replayed.kept.findLast((m) => m.role === "assistant");
      return lastAssistant === undefined ? "" : extractText(lastAssistant.content);
    })
    .exhaustive();
}

/** A completed iteration's ending when it is the reply: a truncated one, or one with no call and no continuation. */
function replyEnding(outcome: DrainedOutcome): TurnEnding | null {
  const calls = outcome.content.some((block) => block.type === "tool_use");
  return match(outcome.verdict)
    .returnType<TurnEnding | null>()
    .with({ kind: "truncated" }, () => ({ kind: "truncated" }))
    .with({ kind: "ok" }, { kind: "repair", instructions: { kind: "tool_args_cut_off" } }, () =>
      calls ? null : { kind: "final" },
    )
    .with(
      { kind: "repair", instructions: { kind: P.union("continuation_prompt", "stream_replay") } },
      () => null,
    )
    .with({ kind: "degrade" }, () => null)
    .exhaustive();
}

function drainedOf(iteration: TurnIterationWithResults["iteration"]): DrainedOutcome {
  return match(iteration)
    .returnType<DrainedOutcome>()
    .with({ status: "completed" }, ({ outcome }) => outcome)
    .with({ status: "degraded", outcome: { kind: "drained" } }, ({ outcome }) => outcome)
    .with(
      { status: P.union("open", "awaiting_tools", "degraded", "interrupted", "failed") },
      ({ iteration: n, status }) => {
        throw new Error(`replayTurnEnding: iteration ${n} (${status}) holds no drained response`);
      },
    )
    .exhaustive();
}

/** The control state with a `partial` outcome's emitted output on the ledger, and its request on the chain when it sent one. */
function withPartial(control: LoopControl, partial: PartialOutcome): LoopControl {
  if (partial.head !== undefined) {
    return recordSent(control, {
      head: partial.head,
      transformations: [],
      emitted: partial.emitted,
    });
  }
  return {
    ...control,
    streamed: {
      text: control.streamed.text + partial.emitted.text,
      toolUseIds: [...control.streamed.toolUseIds, ...partial.emitted.toolUseIds],
    },
  };
}

/** `messages` without a trailing continuation prompt: no kept reply answers it. */
export function withoutTrailingContinuation(
  messages: ReadonlyArray<Message>,
): ReadonlyArray<Message> {
  const last = messages.at(-1);
  const continuation =
    last?.role === "user" &&
    Array.isArray(last.content) &&
    last.content.some((b) => b.type === "text" && b.harness === "continuation");
  return continuation ? messages.slice(0, -1) : messages;
}

/** A stored usage as `Usage`: a field the row leaves unset stays absent. */
function storedUsage(usage: DrainedOutcome["usage"]): Usage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cacheReadTokens !== undefined && { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheCreationTokens !== undefined && {
      cacheCreationTokens: usage.cacheCreationTokens,
    }),
    ...(usage.reasoningTokens !== undefined && { reasoningTokens: usage.reasoningTokens }),
  };
}

function isCapRow(iteration: TurnIterationWithResults["iteration"]): boolean {
  return isMatching({ status: "degraded", degradeReason: "iteration_cap" }, iteration);
}
