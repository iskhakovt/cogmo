import type { Message } from "../../llm/types.js";
import { type FixedCutoff, fixAttachmentCutoff } from "../attachments/attachment-cutoff.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import { renderStoredMessages } from "../attachments/render-stored-content.js";
import type { EpochSnapshot } from "../system-prompt-snapshot.js";
import type { TurnTranscript } from "./load-turn-transcript.js";
import type { TurnModel } from "./resolve-turn-model.js";

export interface TurnView {
  /** The loaded history as sent, positionally aligned with `transcript.history`. */
  messages: Message[];
  /** Where the turn's own message sits in `messages`. */
  turnIndex: number;
  /** The cutoff the view renders under, and whether the turn moved it. */
  cutoff: FixedCutoff;
}

/**
 * The turn's history as sent (design/prompt-caching.md → One renderer): the
 * attachment cutoff fixed from the refs' sizes, the route's attachment budget
 * and the epoch's cutoff, then every row rendered under it.
 */
export async function renderTurnView(
  deps: { attachmentReader: AttachmentReader },
  args: {
    transcript: TurnTranscript;
    turnModel: Pick<TurnModel, "attachmentBudget">;
    snapshot: EpochSnapshot | null;
  },
): Promise<TurnView> {
  const { history, turn } = args.transcript;
  const turnIndex = history.messageIds.lastIndexOf(turn.id);
  if (turnIndex === -1) {
    throw new Error(`user message ${turn.id} is missing from the turn's history`);
  }
  const cutoff = fixAttachmentCutoff({
    messages: history.messages,
    messageIds: history.messageIds,
    end: turnIndex,
    current: args.snapshot?.attachmentCutoff ?? null,
    budget: args.turnModel.attachmentBudget,
  });
  const messages = await renderStoredMessages(
    history.messages,
    history.messageIds,
    deps.attachmentReader,
    cutoff.cutoff,
  );
  return { messages, turnIndex, cutoff };
}
