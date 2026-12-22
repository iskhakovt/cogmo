import { match } from "ts-pattern";
import type { TurnRouting } from "../../transport/delivery-router.js";
import type { InboundMessageSource } from "../../transport/store/schema.js";
import { type InboundContent, renderInboundText } from "../conversation/inbound-content.js";
import type { TurnBatchSource } from "../store/turns.js";

/** One row of the turn's inbound batch, as `load-inbound` returns it. */
export interface InboundRow {
  id: string;
  content: InboundContent;
  source: InboundMessageSource;
}

/** An inbound row's content after voice transcription. */
export interface SubstitutedInbound {
  /** The inbound row's id, which keys anything arrival stores for it. */
  id: string;
  content: InboundContent;
}

/**
 * The batch's cursors, in id order over the turn's admitted rows.
 * `maxInboundId` is the batch's greatest id: the cursor its rows are written
 * with, and the turn's name for what is keyed on it. `firstInboundId` is its
 * least, the tool-retry token: the admitted rows are fixed once the turn
 * opens, so it is the same on every attempt of the turn.
 *
 * Both are empty only for an empty batch, which admission never lets through.
 */
export function batchCursors(inboundMessages: ReadonlyArray<InboundRow>): {
  maxInboundId: string;
  firstInboundId: string;
} {
  return {
    maxInboundId: inboundMessages.at(-1)?.id ?? "",
    firstInboundId: inboundMessages[0]?.id ?? "",
  };
}

/**
 * How the turn's reply is routed, by its batch's class: a `user` batch
 * replies to the sessions that sent it; a `scheduled` or `pipeline` one has no
 * originating session and broadcasts to every reachable one.
 */
export function turnRouting(
  batchSource: TurnBatchSource,
  inboundIds: ReadonlyArray<string>,
): TurnRouting {
  return match(batchSource)
    .returnType<TurnRouting>()
    .with("user", () => ({ kind: "reply", inboundIds }))
    .with("scheduled", "pipeline", () => ({ kind: "broadcast" }))
    .exhaustive();
}

/**
 * Each inbound row after voice transcription: every consumer downstream
 * derives from this. A forwarded clip's transcript keeps the clip's
 * `forwarded` marking, as forwarded text does; `renderUserContent` and the
 * attachment resolution render it into its `<forwarded_message>` element, and
 * the recall query reads the bare text. The cursor walks `transcripts` in the
 * order they were produced: voice blocks, in inbound order.
 */
export function substituteTranscripts(
  inboundMessages: ReadonlyArray<InboundRow>,
  transcripts: ReadonlyArray<string>,
): ReadonlyArray<SubstitutedInbound> {
  let cursor = 0;
  return inboundMessages.map((m) => {
    if (typeof m.content === "string") return { id: m.id, content: m.content };
    const blocks = m.content.map((b) => {
      if (b.type !== "voice") return b;
      const text = transcripts[cursor++] ?? "";
      return {
        type: "text",
        text,
        ...(b.forwarded !== undefined && { forwarded: b.forwarded }),
      } as const;
    });
    return { id: m.id, content: blocks };
  });
}

/**
 * The text of a batch without attachments, as `messages.content` stores it:
 * each row's text, forwarded text inside its element, joined on newlines.
 */
export function renderUserContent(
  substitutedMessages: ReadonlyArray<Pick<SubstitutedInbound, "content">>,
): string {
  return substitutedMessages
    .map(({ content }) =>
      typeof content === "string"
        ? content
        : content
            .filter((b) => b.type === "text")
            .map((b) => renderInboundText(b.text, b.forwarded))
            .join("\n"),
    )
    .join("\n");
}
