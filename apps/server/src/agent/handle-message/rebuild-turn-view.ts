import type { Logger } from "pino";
import { match } from "ts-pattern";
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
 * and committed rows: the pinned system prompt and the frozen tools, then
 * the rows through the turn's own under the pinned summary, rendered under
 * the pinned attachment cutoff, with the recorded rewrite, the thinking strip
 * and the stored turn context. The bytes `prepareTurn` built, so the heads an
 * iteration stores chain from the same base and messages
 * (design/turn-workflow.md → `turn_inputs`).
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
 */
export async function rebuildTurnViewAt(
  deps: RebuildTurnViewDeps,
  args: RebuildTurnViewArgs,
): Promise<{ transcript: Transcript; historyStart: string }> {
  const { pins, toolTable } = args.inputs;
  const prompt = await loadPrompt(deps, pins.prompt);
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

  const view = applyViewRewrite(rendered, messageIds, pins.viewRewrite);
  const ownIndex = view.length - 1;
  const { epoch, stripBefore } = match(prompt)
    .returnType<{ epoch: "opened" | "continued"; stripBefore: number }>()
    .with({ kind: "epoch", openedBy: args.userMessageId }, () => ({
      epoch: "opened",
      stripBefore: ownIndex,
    }))
    .with({ kind: "epoch" }, ({ openedBy }) => {
      if (pins.viewRewrite !== null) throw new Error("a rewritten view under a continued epoch");
      // Before the epoch's opening row, or its own when the opener is not in view.
      const openerIndex = messageIds.indexOf(openedBy);
      return { epoch: "continued", stripBefore: openerIndex === -1 ? ownIndex : openerIndex };
    })
    // A prefix of the turn's own. Its cutoff is fixed from none, so a set one
    // advanced, and takes the thinking before the turn's row with it
    // (design/prompt-caching.md → source (d) → Stage turns).
    .with({ kind: "own" }, () => ({
      epoch: "opened",
      stripBefore: pins.attachmentCutoff === null ? 0 : ownIndex,
    }))
    .exhaustive();
  const messages = stripThinkingBefore(view, stripBefore);

  const transcript = openTranscript(
    {
      system: prompt.rendered,
      tools: bindFrozenTools(toolTable, new ToolRegistry()).definitions(),
      epoch,
    },
    { kind: pins.viewRewrite === null ? "unchanged" : "rewritten", messages },
    args.log,
  );
  return { transcript, historyStart: historyStart(messageIds, null) };
}

type PromptPin = FrozenTurnInputsValue["pins"]["prompt"];

/** The pinned system prompt: its epoch's snapshot row with the row that opened it, or the turn's own text. */
async function loadPrompt(
  deps: Pick<RebuildTurnViewDeps, "runInTx" | "agentStore">,
  pin: PromptPin,
): Promise<
  { kind: "epoch"; rendered: string; openedBy: string } | { kind: "own"; rendered: string }
> {
  return match(pin)
    .returnType<ReturnType<typeof loadPrompt>>()
    .with({ kind: "epoch" }, async ({ snapshotId }) => {
      const epoch = await deps.runInTx((tx) =>
        deps.agentStore.getSystemPromptSnapshot(tx, snapshotId),
      );
      if (epoch === undefined) throw new Error(`no system prompt snapshot ${snapshotId}`);
      return { kind: "epoch", rendered: epoch.rendered, openedBy: epoch.openedBy };
    })
    .with({ kind: "own" }, async ({ rendered }) => ({ kind: "own", rendered }))
    .exhaustive();
}
