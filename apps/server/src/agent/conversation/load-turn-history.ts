import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import { withRejectedOriginals } from "../attachments/render-stored-content.js";
import { formatSummaryMessage } from "../context.js";
import type { CompactionSummary, TranscriptStore } from "../store/index.js";
import { refOriginals, type StoredMessage } from "../stored-content.js";
import type { TranscriptHead } from "../transcript-head.js";
import { type TurnContext, withTurnContext } from "../turn-context.js";

export interface LoadTurnHistoryDeps {
  runInTx: Transactor;
  agentStore: TranscriptStore;
  transportStore: Pick<TransportStore, "listRejectedAttachmentOriginals">;
}

export interface TurnHistory {
  /**
   * Stored content: attachments are refs, which the renderer resolves, except
   * one whose original a provider rejected, which is its placeholder.
   */
  messages: StoredMessage[];
  messageIds: (string | null)[];
  turnContexts: (TurnContext | null)[];
  /**
   * Each row's transcript head, positionally aligned with `messages`: null
   * for the summary entry, user rows and rows written before heads. Optional
   * because a `load-turn-transcript` memo written before heads lacks it, and
   * an absent field skips the across-turn check (design/prompt-caching.md →
   * Head check → Replay safety).
   */
  heads?: (TranscriptHead | null)[];
  turn: { id: string; createdAt: string } | null;
}

/**
 * The row a turn leads with: a chat turn's user row, named by its `turns`
 * row, or a pipeline stage's prompt row, found by the stage's inbound.
 */
export type TurnRowRef =
  { kind: "message"; id: string } | { kind: "stage_prompt"; inboundId: string };

/** The turn's row is not the conversation's: the turn can't be served. */
export class TurnRowMissingError extends Error {
  constructor(conversationId: string, ref: TurnRowRef) {
    const what = ref.kind === "message" ? `user row ${ref.id}` : `prompt row on ${ref.inboundId}`;
    super(`conversation ${conversationId} has no ${what}`);
    this.name = "TurnRowMissingError";
  }
}

/**
 * Load a conversation's history as the turn should see it: the newest durable
 * summary standing in for everything up to its cutoff, followed by the
 * messages that arrived after, each turn-starting message led by the turn
 * context it was sent with.
 *
 * A ref whose original a provider rejected loads as the rejection
 * placeholder (design/transport/attachments.md → Rejected attachments).
 *
 * This is the compacted view, and it is deliberately not what `listMessages`
 * returns. The Observer and the web history read take the raw transcript, so
 * fact extraction still sees every turn; only the LLM-facing path collapses the
 * prefix and carries the turn contexts.
 *
 * `messageIds`, `turnContexts` and `heads` are positionally aligned with
 * `messages` — `messageIds[i]` is the `messages` row backing `messages[i]`, or
 * `null` for the synthetic summary entry, `turnContexts[i]` the structured
 * inputs of the block leading it, or `null` for a message without one, and
 * `heads[i]` the row's transcript head. Callers that need
 * to map a compaction split point back to a durable cutoff (to persist a
 * summary of their own) walk `messageIds`; see `summarizedSpan`.
 *
 * `turn` is the row the running turn leads with ({@link TurnRowRef}), read in
 * the same transaction: its id keys the turn context and its `created_at`, as
 * an ISO string since the result is step state, is the time the context
 * shows. `null` when the caller names no row, as `/compact` does; a named row
 * the conversation lacks throws `TurnRowMissingError`.
 */
export async function loadTurnHistory(
  deps: LoadTurnHistoryDeps,
  args: { conversationId: string; turnRow: TurnRowRef | null },
): Promise<TurnHistory> {
  const { history } = await loadTurnHistoryUnder(deps, {
    ...args,
    summary: { kind: "latest" },
    turnRowContext: "applied",
  });
  return history;
}

/**
 * Which summary a history loads under: the conversation's newest, or the one
 * through a given cutoff, `null` naming none.
 */
export type SummarySelection = { kind: "latest" } | { kind: "through"; cutoff: string | null };

/**
 * {@link loadTurnHistory} under the summary `summary` selects, with that
 * summary's cutoff: the history a turn's frozen inputs pin. A cutoff with no
 * stored summary throws. `turnRowContext` `omitted` loads the turn's own row
 * without its stored turn context, as the turn that is still settling it
 * reads the row.
 */
export async function loadTurnHistoryUnder(
  deps: LoadTurnHistoryDeps,
  args: {
    conversationId: string;
    turnRow: TurnRowRef | null;
    summary: SummarySelection;
    turnRowContext: "applied" | "omitted";
  },
): Promise<{ history: TurnHistory; summaryCutoff: string | null }> {
  return deps.runInTx(async (tx) => {
    const turn = await findTurn(tx, deps.agentStore, args.conversationId, args.turnRow);
    const summary = await selectSummary(tx, deps.agentStore, args.conversationId, args.summary);
    const rows = summary
      ? await deps.agentStore.getHistoryAfter(tx, args.conversationId, summary.throughMessageId)
      : await deps.agentStore.listMessages(tx, args.conversationId);
    const stored = new Map(
      (
        await deps.agentStore.listTurnContexts(
          tx,
          args.conversationId,
          summary?.throughMessageId ?? null,
        )
      )
        .filter((c) => args.turnRowContext === "applied" || c.messageId !== turn?.id)
        .map((c) => [c.messageId, c] as const),
    );

    const rejected = new Set(
      await deps.transportStore.listRejectedAttachmentOriginals(
        tx,
        R.unique(rows.flatMap(({ content }) => refOriginals(content))),
      ),
    );

    const messages = rows.map(({ id, role, content: rowContent }): StoredMessage => {
      const content = withRejectedOriginals(rowContent, rejected);
      const context = stored.get(id);
      return context ? withTurnContext({ role, content }, context.rendered) : { role, content };
    });
    const messageIds = rows.map((row): string | null => row.id);
    const turnContexts = rows.map((row) => stored.get(row.id)?.context ?? null);
    const heads = rows.map((row) => row.transcriptHead);

    if (!summary) {
      return { history: { messages, messageIds, turnContexts, heads, turn }, summaryCutoff: null };
    }
    return {
      history: {
        messages: [formatSummaryMessage(summary.summary), ...messages],
        messageIds: [null, ...messageIds],
        turnContexts: [null, ...turnContexts],
        heads: [null, ...heads],
        turn,
      },
      summaryCutoff: summary.throughMessageId,
    };
  });
}

async function selectSummary(
  tx: Transaction,
  agentStore: TranscriptStore,
  conversationId: string,
  selection: SummarySelection,
): Promise<CompactionSummary | undefined> {
  return match(selection)
    .with({ kind: "latest" }, () => agentStore.getLatestSummary(tx, conversationId))
    .with({ kind: "through", cutoff: null }, () => Promise.resolve(undefined))
    .with({ kind: "through", cutoff: P.string }, async ({ cutoff }) => {
      const found = await agentStore.getSummaryThrough(tx, conversationId, cutoff);
      if (found === undefined) {
        throw new Error(`conversation ${conversationId} has no summary through ${cutoff}`);
      }
      return found;
    })
    .exhaustive();
}

async function findTurn(
  tx: Transaction,
  agentStore: TranscriptStore,
  conversationId: string,
  ref: TurnRowRef | null,
): Promise<TurnHistory["turn"]> {
  if (ref === null) return null;
  const row = await match(ref)
    .with({ kind: "message" }, ({ id }) => agentStore.findUserMessage(tx, conversationId, id))
    .with({ kind: "stage_prompt" }, ({ inboundId }) =>
      agentStore.findUserMessageByInbound(tx, conversationId, inboundId),
    )
    .exhaustive();
  if (row === undefined) throw new TurnRowMissingError(conversationId, ref);
  return { id: row.id, createdAt: row.createdAt.toISOString() };
}

/**
 * What a summary covering `messages[0 … splitIdx)` actually replaces.
 *
 * `cutoff` is the last persisted message id inside the span — the durable
 * position the summary advances to. `messageCount` counts only real messages,
 * excluding the synthetic entry a previous summary occupies: a span of
 * `[storedSummary, m1, m2]` replaces two messages, not three, and any floor
 * expressed in messages has to say so.
 *
 * `null` when the span holds no persisted messages at all, which happens only
 * when it is the previously-stored summary and nothing else — summarizing that
 * re-summarizes a summary while advancing nothing.
 */
export function summarizedSpan(
  messageIds: ReadonlyArray<string | null>,
  splitIdx: number,
): { cutoff: string; messageCount: number } | null {
  const real = R.pipe(messageIds.slice(0, Math.max(0, splitIdx)), R.filter(R.isNonNullish));
  const cutoff = R.last(real);
  return cutoff === undefined ? null : { cutoff, messageCount: real.length };
}
