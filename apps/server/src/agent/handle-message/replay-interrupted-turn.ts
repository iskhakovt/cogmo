/**
 * What an interrupted turn keeps, read from its iterations once the interrupt
 * closed them (design/turn-workflow.md → Busy policy and interrupt): the
 * completed iterations as `persistTurn` writes them, the fragment the last
 * one streamed or the reply it committed, and the closing copy.
 */

import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { ContentBlock, Message, TextBlock } from "../../llm/types.js";
import { replayLoopControl } from "../loop/control.js";
import type { PartialOutcome, TurnIterationWithResults } from "../store/turn-iterations.js";
import type { ToolRegistry } from "../tools.js";
import type { SentRequest } from "../transcript-head.js";
import { STREAM_STOPPED_COPY } from "./finish-stream.js";
import { replayTurnEnding } from "./replay-turn-ending.js";

/**
 * The interrupted turn's closing copy, the text its stream's abort shows, as
 * an assistant text block tagged `interrupt_notice`.
 */
export const INTERRUPT_NOTICE_BLOCK: Readonly<TextBlock> = {
  type: "text",
  text: STREAM_STOPPED_COPY,
  harness: "interrupt_notice",
};

export interface InterruptedTranscript {
  /** The messages after the view, the closing copy in the last. */
  kept: ReadonlyArray<Message>;
  /** The requests the turn sent, the fragment's included once it passed a fence. */
  sent: ReadonlyArray<SentRequest>;
  /** Whether a drained response reported a diverging transformation. */
  diverged: boolean;
  /** The drained responses' output tokens, summed. */
  outputTokens: number;
}

/**
 * The kept transcript from the turn's iterations, 1 to k in order, as the
 * interrupt's close leaves them: each `completed` but the last, which is
 * `completed` (a tool round, a continuation or a reply), `interrupted` with
 * its fragment, or `degraded`. The closing copy is the last block of the
 * last kept message when that is an assistant row, else a row of its own,
 * so no two assistant rows follow each other:
 *
 * - **A reply** (`final` or `truncated`) is kept with its iteration's head,
 *   the copy after it.
 * - **A fragment**'s text and the copy are one row, with the fragment's head
 *   once it passed a fence; an empty fragment keeps no text.
 * - **A degrade** keeps the iterations before it, as `persistTurn` replays a
 *   degraded ending, and none of its output; the copy is a row of its own.
 * - **No iteration**: the copy alone.
 *
 * An `open` or `awaiting_tools` last iteration, which the close moves on, or
 * a `failed` one, throws.
 */
export function replayInterruptedTurn(
  rows: ReadonlyArray<TurnIterationWithResults>,
  tools: Pick<ToolRegistry, "get">,
): InterruptedTranscript {
  const last = rows.at(-1);
  if (last === undefined) {
    return { kept: withClosing([], []), sent: [], diverged: false, outputTokens: 0 };
  }
  return match(last.iteration)
    .returnType<InterruptedTranscript>()
    .with({ status: "completed" }, () => {
      const replay = replayLoopControl(rows, tools);
      return {
        kept: withClosing(replay.messages, []),
        sent: replay.control.sent,
        diverged: replay.control.diverged,
        outputTokens: outputTokensOf(rows),
      };
    })
    .with({ status: "interrupted" }, ({ outcome }) =>
      afterFragment(rows.slice(0, -1), outcome, tools),
    )
    .with({ status: "degraded" }, () => {
      const ended = replayTurnEnding(rows, tools);
      return {
        kept: withClosing(ended.appended, []),
        sent: ended.control.sent,
        diverged: ended.control.diverged,
        outputTokens: ended.usage.outputTokens,
      };
    })
    .with({ status: P.union("open", "awaiting_tools", "failed") }, ({ iteration, status }) => {
      throw new Error(`replayInterruptedTurn: iteration ${iteration} is ${status} after the close`);
    })
    .exhaustive();
}

function afterFragment(
  used: ReadonlyArray<TurnIterationWithResults>,
  fragment: PartialOutcome,
  tools: Pick<ToolRegistry, "get">,
): InterruptedTranscript {
  const replay = replayLoopControl(used, tools);
  const text = fragment.emitted.text;
  return {
    kept: withClosing(replay.messages, text === "" ? [] : [{ type: "text", text }]),
    sent:
      fragment.head === undefined ? replay.control.sent : [...replay.control.sent, fragment.head],
    diverged: replay.control.diverged,
    outputTokens: outputTokensOf(used),
  };
}

/** The completed iterations' output tokens, summed: every row `replayLoopControl` accepted. */
function outputTokensOf(used: ReadonlyArray<TurnIterationWithResults>): number {
  return R.sumBy(used, ({ iteration }) =>
    match(iteration)
      .with({ status: "completed" }, ({ outcome }) => outcome.usage.outputTokens)
      .with(
        { status: P.union("open", "awaiting_tools", "degraded", "interrupted", "failed") },
        () => 0,
      )
      .exhaustive(),
  );
}

/**
 * `messages` with `before` and the closing copy appended to the last
 * message when it is an assistant row, else as an assistant row of their own.
 */
function withClosing(
  messages: ReadonlyArray<Message>,
  before: ReadonlyArray<TextBlock>,
): ReadonlyArray<Message> {
  const notice: ReadonlyArray<ContentBlock> = [...before, { ...INTERRUPT_NOTICE_BLOCK }];
  const last = messages.at(-1);
  if (last?.role !== "assistant") return [...messages, { role: "assistant", content: [...notice] }];
  const content: ReadonlyArray<ContentBlock> =
    typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
  return [...messages.slice(0, -1), { role: "assistant", content: [...content, ...notice] }];
}
