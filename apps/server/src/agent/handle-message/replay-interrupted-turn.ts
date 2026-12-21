/**
 * What an interrupted turn keeps, read from its iterations once the interrupt
 * closed them (design/turn-workflow.md → Busy policy and interrupt): the
 * completed iterations as `persistTurn` writes them, the fragment the last
 * one streamed, and one assistant row with the closing copy.
 */

import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { Message, TextBlock } from "../../llm/types.js";
import { replayLoopControl } from "../loop/control.js";
import type { TurnIterationOutcomeValue } from "../store/schema.js";
import type { TurnIterationWithResults } from "../store/turn-iterations.js";
import type { ToolRegistry } from "../tools.js";
import type { SentRequest } from "../transcript-head.js";

type PartialOutcome = Extract<TurnIterationOutcomeValue, { kind: "partial" }>;

/** The interrupted turn's closing copy: the text its stream's abort shows. */
const INTERRUPT_NOTICE_COPY = "Stopped to read your new message.";

/** The closing copy as its block: an assistant text block tagged `interrupt_notice`. */
export const INTERRUPT_NOTICE_BLOCK: Readonly<TextBlock> = {
  type: "text",
  text: INTERRUPT_NOTICE_COPY,
  harness: "interrupt_notice",
};

export interface InterruptedTranscript {
  /** The messages after the view, the closing row last. */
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
 * interrupt's close leaves them: each `completed`, but the last, which may be
 * `interrupted` with its fragment. The fragment's text and the closing copy
 * are one assistant row, the copy its second block; with no fragment text
 * the copy is a row of its own. A turn with no iteration keeps the closing
 * row alone. A last iteration in any other status, or a completed one that
 * ends on an assistant row, which only an ending leaves, throws.
 */
export function replayInterruptedTurn(
  rows: ReadonlyArray<TurnIterationWithResults>,
  tools: Pick<ToolRegistry, "get">,
): InterruptedTranscript {
  const last = rows.at(-1);
  if (last === undefined) {
    return { kept: [closingRow([])], sent: [], diverged: false, outputTokens: 0 };
  }
  const n = last.iteration.iteration;
  const end = match(last.iteration)
    .returnType<{
      used: ReadonlyArray<TurnIterationWithResults>;
      fragment: PartialOutcome | null;
    }>()
    .with({ status: "completed" }, () => ({ used: rows, fragment: null }))
    .with({ status: "interrupted" }, ({ outcome }) => ({
      used: rows.slice(0, -1),
      fragment: outcome,
    }))
    .with({ status: P.union("open", "awaiting_tools", "degraded", "failed") }, ({ status }) => {
      throw new Error(`replayInterruptedTurn: iteration ${n} is ${status} after the close`);
    })
    .exhaustive();

  const replay = replayLoopControl(end.used, tools);
  if (replay.messages.at(-1)?.role === "assistant") {
    throw new Error(`replayInterruptedTurn: iteration ${n} ended the loop`);
  }
  const fragmentText = end.fragment?.emitted.text ?? "";
  const head = end.fragment?.head;
  return {
    kept: [
      ...replay.messages,
      closingRow(fragmentText === "" ? [] : [{ type: "text", text: fragmentText }]),
    ],
    sent: head === undefined ? replay.control.sent : [...replay.control.sent, head],
    diverged: replay.control.diverged,
    outputTokens: R.sumBy(end.used, ({ iteration }) =>
      match(iteration)
        .with({ status: "completed" }, ({ outcome }) => outcome.usage.outputTokens)
        // `replayLoopControl` accepted every used row as completed.
        .with(
          { status: P.union("open", "awaiting_tools", "degraded", "interrupted", "failed") },
          () => 0,
        )
        .exhaustive(),
    ),
  };
}

function closingRow(before: ReadonlyArray<TextBlock>): Message {
  return { role: "assistant", content: [...before, { ...INTERRUPT_NOTICE_BLOCK }] };
}
