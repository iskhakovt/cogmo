import type { Logger } from "pino";
import type { Transactor } from "../../db/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import { renderStoredMessages } from "../attachments/render-stored-content.js";
import { loadTurnHistoryUnder } from "../conversation/load-turn-history.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { TranscriptStore } from "../store/transcript.js";
import { historyStart, stripThinkingBefore } from "../system-prompt-snapshot.js";
import { ToolRegistry } from "../tools.js";
import { openTranscript, type Transcript } from "../transcript.js";
import { bindFrozenTools } from "../turn-tools.js";
import { applyViewRewrite } from "./view-rewrite.js";

export interface RebuildTurnViewDeps {
  runInTx: Transactor;
  agentStore: TranscriptStore;
  transportStore: Pick<TransportStore, "listRejectedAttachmentOriginals">;
  attachmentReader: AttachmentReader;
}

export interface RebuildTurnViewArgs {
  conversationId: string;
  /** The turn's user row, `turns.user_message_id`. */
  userMessageId: string;
  inputs: FrozenTurnInputsValue;
  log: Logger;
}

/**
 * The transcript a turn's requests open from, rebuilt from its frozen inputs
 * and committed rows: the epoch's system prompt and the frozen tools, then
 * the rows through the turn's own under the pinned summary, rendered under
 * the pinned attachment cutoff, with the recorded rewrite, the thinking strip
 * and the stored turn context. The bytes `prepareTurn` built, so the heads an
 * iteration stores chain from the same base and messages
 * (design/turn-workflow.md → `turn_inputs`).
 *
 * @public `turnWorkflow`'s `llmIteration`, `completeIteration`,
 * `degradedReply` and `persistTurn` activities, build step 5.
 */
export async function rebuildTurnView(
  deps: RebuildTurnViewDeps,
  args: RebuildTurnViewArgs,
): Promise<Transcript> {
  return (await rebuildTurnViewAt(deps, args)).transcript;
}

/**
 * {@link rebuildTurnView}, with the first row after the pinned summary: the
 * `historyStart` the turn's row heads record (design/prompt-caching.md → Head
 * check).
 *
 * @public `turnWorkflow`'s `degradedReply` and `persistTurn` activities, build step 5.
 */
export async function rebuildTurnViewAt(
  deps: RebuildTurnViewDeps,
  args: RebuildTurnViewArgs,
): Promise<{ transcript: Transcript; historyStart: string }> {
  const { pins, toolTable } = args.inputs;
  const epoch = await deps.runInTx((tx) =>
    deps.agentStore.getSystemPromptSnapshot(tx, pins.systemPromptSnapshotId),
  );
  if (epoch === undefined) {
    throw new Error(`no system prompt snapshot ${pins.systemPromptSnapshotId}`);
  }
  const { history } = await loadTurnHistoryUnder(deps, {
    conversationId: args.conversationId,
    turnRow: { kind: "message", id: args.userMessageId },
    summary: { kind: "through", cutoff: pins.compactionCutoff },
    turnRowContext: "applied",
  });
  // The turn's own row ends its view; a row after it is a later write's.
  const end = history.messageIds.lastIndexOf(args.userMessageId) + 1;
  if (history.turnContexts[end - 1] == null) {
    throw new Error(`user row ${args.userMessageId} has no stored turn context`);
  }
  const messageIds = history.messageIds.slice(0, end);
  const rendered = await renderStoredMessages(
    history.messages.slice(0, end),
    messageIds,
    deps.attachmentReader,
    pins.attachmentCutoff,
  );

  const opened = epoch.openedBy === args.userMessageId;
  if (!opened && pins.viewRewrite !== null) {
    throw new Error("a rewritten view under a continued epoch");
  }
  // An opening turn strips every thinking block before its own row; a
  // continuing one those before the epoch's opening row, or before its own
  // when the opener is not in view.
  const openerIndex = messageIds.indexOf(epoch.openedBy);
  const view = applyViewRewrite(rendered, messageIds, pins.viewRewrite);
  const messages = stripThinkingBefore(
    view,
    opened || openerIndex === -1 ? view.length - 1 : openerIndex,
  );

  const transcript = openTranscript(
    {
      system: epoch.rendered,
      tools: bindFrozenTools(toolTable, new ToolRegistry()).definitions(),
      epoch: opened ? "opened" : "continued",
    },
    { kind: pins.viewRewrite === null ? "unchanged" : "rewritten", messages },
    args.log,
  );
  return { transcript, historyStart: historyStart(messageIds, null) };
}
