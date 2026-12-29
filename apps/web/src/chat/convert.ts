import type { ThreadMessageLike } from "@assistant-ui/react";
import type { ChatHistoryAttachment, ChatHistoryMessage, StreamEvent } from "@cogmo/contracts";

/** A tool call accumulated from `tool_start` (+ a later `tool_result`) during a turn. */
export interface UiToolCall {
  id: string;
  name: string;
  args: unknown;
  result?: string | undefined;
  isError?: boolean | undefined;
}

/** The SPA's own message model — fed to assistant-ui via `convertMessage`. */
export interface UiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  tools: UiToolCall[];
}

/** A message the tab made itself: one the user sent, or a note. */
export interface LocalMessage {
  message: UiMessage;
  /** On a send the server accepted, the id of its inbound message. */
  inboundId?: string;
}

/**
 * A turn's reply as its stream writes it, in the bubbles its stored rows will
 * have (`toChatHistory`): one for each step with text.
 */
export interface LiveReply {
  /** The stream key of the turn. */
  turn: string;
  earlier: readonly UiMessage[];
  /** The bubble the stream writes to. */
  current: UiMessage;
  /** The step that wrote to `current` is over: text after it is another step's. */
  stepEnded: boolean;
}

export function startReply(turn: string): LiveReply {
  return { turn, earlier: [], current: replyBubble(turn, 0), stepEnded: false };
}

function replyBubble(turn: string, index: number): UiMessage {
  return { id: `reply-${turn}-${index}`, role: "assistant", text: "", tools: [] };
}

/**
 * A run of a user message's text: the user's own, or a message they forwarded.
 * `at` is where the run starts in the text, a stable key.
 */
export type UserTextSegment =
  | { kind: "text"; text: string; at: number }
  | { kind: "forwarded"; from: string; body: string; at: number };

/**
 * The exact element the server wraps forwarded text in: attribute values with
 * `& " < >` as entities, and the body on its own lines unless it's empty.
 */
const FORWARDED_MESSAGE =
  /<forwarded_message from="([^"<>]*)" origin="(?:user|hidden_user|chat|channel)" sent="[^"<>]*">(?:\n([\s\S]*?)\n)?<\/forwarded_message>/g;

/**
 * A user message's text split around its forwarded messages, so each renders
 * as a quote naming its sender. Anything but the exact element stays text.
 */
export function splitForwarded(text: string): UserTextSegment[] {
  const segments: UserTextSegment[] = [];
  let at = 0;
  for (const match of text.matchAll(FORWARDED_MESSAGE)) {
    segments.push(...ownText(text.slice(at, match.index), at));
    segments.push({
      kind: "forwarded",
      from: decodeEntities(match[1] ?? ""),
      body: decodeForwardedTags(match[2] ?? ""),
      at: match.index,
    });
    at = match.index + match[0].length;
  }
  if (segments.length === 0) return [{ kind: "text", text, at: 0 }];
  return [...segments, ...ownText(text.slice(at), at)];
}

/** Text beside a forwarded message, without the line breaks that separate it from the quote. */
function ownText(slice: string, at: number): UserTextSegment[] {
  const text = slice.replace(/^\n+|\n+$/g, "");
  return text === "" ? [] : [{ kind: "text", text, at }];
}

/** A body with the `forwarded_message` tags the server escaped as `&lt;` shown as written. */
function decodeForwardedTags(body: string): string {
  return body.replace(/&lt;(?=[\s\\/]*forwarded_message)/gi, "<");
}

function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Map a persisted history turn into the live message model: its text, each
 * attachment as a bracketed line after it, and no tool cards.
 */
export function historyToUi(message: ChatHistoryMessage): UiMessage {
  const text = [message.text, ...message.attachments.map(attachmentLine)]
    .filter((line) => line !== "")
    .join("\n");
  return { id: message.id, role: message.role, text, tools: [] };
}

/**
 * The chat: history, and the tab's own messages it doesn't have yet. A send is
 * in history once a turn's user row holds it, a reply once a row of its turn
 * is there. A message history lacks goes before the tab's next one that it
 * has, or at the end.
 */
export function mergeChat(
  history: readonly ChatHistoryMessage[],
  local: readonly (LocalMessage | LiveReply)[],
): readonly UiMessage[] {
  const merged = history.map(historyToUi);
  let at = merged.length;
  for (const entry of [...local].reverse()) {
    const stored = history.filter((m) =>
      "turn" in entry
        ? m.role === "assistant" && m.turn === entry.turn
        : entry.inboundId !== undefined && m.inboundIds?.includes(entry.inboundId),
    );
    const first = stored[0];
    if (first === undefined) {
      merged.splice(at, 0, ...("turn" in entry ? bubblesOf(entry) : [entry.message]));
      continue;
    }
    at = merged.findIndex((m) => m.id === first.id);
    if ("turn" in entry) {
      const shown = storedReply(stored, entry);
      merged.splice(0, merged.length, ...merged.map((m) => shown.get(m.id) ?? m));
    }
  }
  return merged;
}

function bubblesOf(reply: LiveReply): UiMessage[] {
  return [...reply.earlier, reply.current];
}

/**
 * A reply's stored rows by id, each with the finished cards the tab saw of the
 * calls it names; one that no row names stays on the last row. A row whose text
 * a live bubble has whole keeps that bubble's id, so the view goes on revealing
 * it where it was: under a new id the rest would appear at once. A provider may
 * repeat a call's id in a later step, so a row looks in its own bubble first,
 * and each card is used once.
 */
function storedReply(
  rows: readonly ChatHistoryMessage[],
  reply: LiveReply,
): ReadonlyMap<string, UiMessage> {
  const bubbles = bubblesOf(reply).map((bubble) => ({
    ...bubble,
    tools: bubble.tools.filter((tool) => tool.result !== undefined),
  }));
  const unpaired = [...bubbles];
  const paired = rows.map((row) => {
    const [bubble] = takeFirst(unpaired, ({ text }) => text === row.text);
    const calls = (row.toolUseIds ?? []).map((id) => ({
      id,
      card: takeFirst(bubble?.tools ?? [], (tool) => tool.id === id),
    }));
    return { row, bubble, calls };
  });
  const loose = bubbles.flatMap((bubble) => bubble.tools);
  const placed = paired.map(({ row, bubble, calls }) => {
    const tools = calls.flatMap(({ id, card }) =>
      card.length > 0 ? card : takeFirst(loose, (tool) => tool.id === id),
    );
    return [row.id, { ...historyToUi(row), ...(bubble && { id: bubble.id }), tools }] as const;
  });
  placed.at(-1)?.[1].tools.push(...loose);
  return new Map(placed);
}

/** Remove the first of `items` that `matches` and return it, or nothing. */
function takeFirst<T>(items: T[], matches: (item: T) => boolean): T[] {
  const at = items.findIndex(matches);
  return at === -1 ? [] : items.splice(at, 1);
}

function attachmentLine(attachment: ChatHistoryAttachment): string {
  if (attachment.kind === "image") return `[Image: ${attachment.name ?? "photo"}]`;
  if (attachment.kind === "document") return `[Document: ${attachment.name}]`;
  return attachment.text;
}

/**
 * Fold one streamed event into the reply. A step's tools run once its text is
 * written, so the first text after a result is the next step's.
 * `tool_result` carries the tool *name*, not its id, so it pairs to the most
 * recent still-pending tool of that name. `thinking_delta` and `status` aren't
 * rendered in this proof.
 */
export function applyStreamEvent(reply: LiveReply, event: StreamEvent): LiveReply {
  const { earlier, current } = reply;
  switch (event.type) {
    case "text_delta": {
      if (event.text === "") return reply;
      if (!reply.stepEnded || current.text === "") {
        const written = { ...current, text: current.text + event.text };
        return { ...reply, current: written, stepEnded: false };
      }
      // A call still without its result is one the new step made ahead of its text.
      const ended = current.tools.filter((tool) => tool.result !== undefined);
      const own = current.tools.filter((tool) => tool.result === undefined);
      return {
        ...reply,
        earlier: [...earlier, { ...current, tools: ended }],
        current: { ...replyBubble(reply.turn, earlier.length + 1), text: event.text, tools: own },
        stepEnded: false,
      };
    }
    case "tool_start": {
      const tool = { id: event.id, name: event.name, args: event.input };
      return { ...reply, current: { ...current, tools: [...current.tools, tool] } };
    }
    case "retract": {
      // The event names the streamed output the turn won't persist: one step's
      // text (always the tail of what streamed) and its tool calls. Whatever it
      // doesn't name came from a step that completed and is in the persisted
      // transcript, so it stays on screen.
      const text = current.text.endsWith(event.text)
        ? current.text.slice(0, current.text.length - event.text.length)
        : current.text;
      // An earlier step's call may have the same id, so only the last one goes.
      const tools = event.toolUseIds.reduce((left, id) => {
        const at = left.findLastIndex((tool) => tool.id === id);
        return left.filter((_, i) => i !== at);
      }, current.tools);
      const stepEnded = reply.stepEnded || event.text !== "";
      const before = earlier.at(-1);
      if (text !== "" || before === undefined) {
        return { ...reply, current: { ...current, text, tools }, stepEnded };
      }
      return {
        ...reply,
        earlier: earlier.slice(0, -1),
        current: { ...before, tools: [...before.tools, ...tools] },
        stepEnded,
      };
    }
    case "tool_result": {
      const tools = [...current.tools];
      const at = tools.findLastIndex((t) => t.name === event.name && t.result === undefined);
      const tool = tools[at];
      if (tool) tools[at] = { ...tool, result: event.output, isError: event.isError };
      return { ...reply, current: { ...current, tools }, stepEnded: true };
    }
    default:
      return reply;
  }
}

/**
 * The reply with a notice that its turn stopped. As in the stored rows, it ends
 * the text it cut off, or stands apart when the step had gone on to its tools.
 */
export function endWithNotice(reply: LiveReply, message: string): LiveReply {
  const { earlier, current } = reply;
  const text = `⚠️ ${message}`;
  if (current.text === "") return { ...reply, current: { ...current, text } };
  if (!reply.stepEnded && current.tools.every((tool) => tool.result !== undefined)) {
    return { ...reply, current: { ...current, text: `${current.text}\n\n${text}` } };
  }
  return {
    ...reply,
    earlier: [...earlier, current],
    current: { ...replyBubble(reply.turn, earlier.length + 1), text },
  };
}

/** Convert the SPA model into the shape assistant-ui renders. */
export function convertMessage(message: UiMessage): ThreadMessageLike {
  const content: ThreadMessageLike["content"] = [
    ...(message.text.length > 0 ? [{ type: "text" as const, text: message.text }] : []),
    ...message.tools.map((tool) => ({
      type: "tool-call" as const,
      toolCallId: tool.id,
      toolName: tool.name,
      argsText: JSON.stringify(tool.args),
      ...(tool.result !== undefined && { result: tool.result }),
      ...(tool.isError !== undefined && { isError: tool.isError }),
    })),
  ];
  return {
    id: message.id,
    role: message.role,
    // assistant-ui rejects an empty content array — keep an empty text placeholder.
    content: content.length > 0 ? content : [{ type: "text", text: "" }],
  };
}
