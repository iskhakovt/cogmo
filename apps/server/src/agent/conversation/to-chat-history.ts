import * as R from "remeda";
import { match } from "ts-pattern";
import { extractText, isHarnessPrompt } from "../../llm/content.js";
import type { TextBlock } from "../../llm/types.js";
import { skillResultMessage } from "../../skills/skill-result-message.js";
import type { ChatHistoryAttachment, ChatHistoryMessage } from "../store/index.js";
import type { TurnRequest } from "../store/turns.js";
import type { StoredContentBlock, StoredMessage } from "../stored-content.js";
import type { SkillResult } from "../turn-context.js";

/**
 * Project a conversation's stored messages onto the history a chat surface
 * displays: each turn's prose and its attachments. Image labels and the
 * loop's harness prompts are dropped; an arrival placeholder is an attachment
 * note, apart from the user's words. Turns with neither prose nor attachments
 * (tool roundtrips, the continuation prompt) are dropped. A turn's rows follow
 * its user row, which `turns` names: that row carries the inbound messages it
 * holds and whether the reply is still owed; it and each reply row, the turn.
 * A reply row also names the tool calls whose cards stand with it; the calls of
 * a dropped row go to the turn's reply row before it, else to its first.
 */
export function toChatHistory(
  rows: ReadonlyArray<StoredMessage & { id: string }>,
  turns: ReadonlyArray<TurnRequest>,
): ChatHistoryMessage[] {
  const requests = new Map(turns.map((turn) => [turn.userMessageId, turn]));
  let current: TurnRequest | undefined;
  // The calls that stand with the turn's latest reply row, or wait for its first.
  let calls: string[] = [];
  let replied = false;
  return rows.flatMap((m) => {
    const request = requests.get(m.id);
    if (request) {
      current = request;
      calls = [];
      replied = false;
    }
    const { text, attachments, toolUseIds } = displayed(m.content);
    if (text.length === 0 && attachments.length === 0) {
      calls.push(...toolUseIds);
      return [];
    }
    const isReply = m.role === "assistant" && current !== undefined;
    if (isReply) {
      calls = replied ? toolUseIds : [...calls, ...toolUseIds];
      replied = true;
    }
    return [
      {
        id: m.id,
        role: m.role,
        text,
        attachments,
        ...(request && { inboundIds: [...request.inboundIds] }),
        ...(request?.held && { running: true as const }),
        ...((request || isReply) && current && { turn: current.executionKey }),
        ...(isReply && { toolUseIds: calls }),
      },
    ];
  });
}

function displayed(content: StoredMessage["content"]): {
  text: string;
  attachments: ChatHistoryAttachment[];
  toolUseIds: string[];
} {
  if (typeof content === "string") return { text: content, attachments: [], toolUseIds: [] };
  const blocks = content.filter((b) => !isHarnessPrompt(b));
  return {
    text: extractText(blocks.filter(isProse)),
    attachments: blocks.flatMap(toAttachment),
    toolUseIds: blocks.filter((b) => b.type === "tool_use").map((b) => b.id),
  };
}

/**
 * `history` with the conversation's scheduled skill results in it, each at the
 * time it was placed: both ids are UUIDv7.
 */
export function withSkillResults(
  history: ReadonlyArray<ChatHistoryMessage>,
  results: ReadonlyArray<Pick<SkillResult, "id" | "skillName" | "text">>,
): ChatHistoryMessage[] {
  const placed = results.map(
    (result): ChatHistoryMessage => ({
      id: result.id,
      role: "assistant",
      text: skillResultMessage(result),
      attachments: [],
    }),
  );
  return R.sortBy([...history, ...placed], (message) => message.id);
}

function toAttachment(block: StoredContentBlock): ChatHistoryAttachment[] {
  return match(block)
    .with({ type: "image_ref" }, (image): ChatHistoryAttachment[] => [
      { kind: "image", name: image.name ?? null, mediaType: image.original.mediaType },
    ])
    .with({ type: "document_ref" }, (document): ChatHistoryAttachment[] => [
      { kind: "document", name: document.name, mediaType: document.mediaType },
    ])
    .with({ type: "text", harness: "attachment_placeholder" }, (note): ChatHistoryAttachment[] => [
      { kind: "placeholder", text: note.text },
    ])
    .otherwise(() => []);
}

/** Whether `block` is prose of the message: text that isn't an arrival label or placeholder. */
function isProse(block: StoredContentBlock): block is TextBlock {
  return (
    block.type === "text" &&
    block.harness !== "image_label" &&
    block.harness !== "attachment_placeholder"
  );
}
