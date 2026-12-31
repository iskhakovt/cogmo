import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lt,
  max,
  ne,
  not,
  or,
  sql,
} from "drizzle-orm";
import * as R from "remeda";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { NOT_TURN_ROW_JSONPATH } from "../../llm/content.js";
import { skillRunMessages, skillRuns, skills } from "../../skills/store/schema.js";
import { inboundMessages } from "../../transport/store/schema.js";
import { type MemoryOrigin, originFrom, recordedOrigin, speakerOrigin } from "../memory-tags.js";
import type { StoredContent, StoredMessage } from "../stored-content.js";
import type { TranscriptHead } from "../transcript-head.js";
import {
  SKILL_RESULTS_SHOWN,
  type SkillResult,
  type TurnContext,
  type UnshownSkillResults,
} from "../turn-context.js";
import {
  conversationSummaries,
  conversations,
  type MessageRole,
  messages,
  profiles,
  type SummarySourceValue,
  type SystemPromptEpochReason,
  systemPromptSnapshots,
  turnContexts,
} from "./schema.js";

/**
 * Sentinel for `messages.output_tokens` meaning "unknown — force a full token
 * count on next turn." Used on:
 *   1. Rows migrated from before the column existed (backfill in 0008).
 *   2. Rows that never had a meaningful output count (user rows, intermediate
 *      tool turns) — harmless because the fast path only reads the most
 *      recent **assistant** row, which always carries the real count.
 */
const UNKNOWN_OUTPUT_TOKENS = -1;

/** Well below the 65,535 parameters one statement can bind. */
const CURSORS_PER_QUERY = 5_000;

/**
 * A row from `conversation_summaries` — the persisted output of the summarize
 * compaction strategy. Distinct from `ConversationSummary`, which is the
 * `/sessions` listing row.
 */
export interface CompactionSummary {
  id: string;
  conversationId: string;
  summary: string;
  throughMessageId: string;
  messagesSummarized: number;
  model: string;
  source: SummarySourceValue;
  createdAt: Date;
}

/** A row from `turn_contexts`: the block a turn-starting user message was sent with. */
export interface StoredTurnContext {
  messageId: string;
  rendered: string;
  context: TurnContext;
}

/** A row from `system_prompt_snapshots`: one epoch's system prompt. */
export interface SystemPromptSnapshot {
  id: string;
  conversationId: string;
  openedBy: string;
  historyStart: string;
  rendered: string;
  configDigest: string;
  /** The last row whose attachments render as placeholders; null: none. */
  attachmentCutoff: string | null;
  /** Why the epoch opened. */
  reason: SystemPromptEpochReason;
  createdAt: Date;
}

/**
 * A row `insertMessages` writes. An assistant row may carry its transcript
 * head; `messages` refuses one on a user row.
 */
export interface NewMessageRow extends StoredMessage {
  transcriptHead?: TranscriptHead;
}

/** A transcript row as the history reads return it, with its transcript head (null on user rows and rows written before heads). */
export interface TranscriptRow extends StoredMessage {
  id: string;
  transcriptHead: TranscriptHead | null;
}

/** The columns of a {@link TranscriptRow}. */
const TRANSCRIPT_ROW = {
  id: messages.id,
  role: messages.role,
  content: messages.content,
  transcriptHead: messages.transcriptHead,
};

/**
 * An attachment a history message carried: an image or a document by name,
 * or the placeholder arrival stored in place of one it couldn't keep.
 */
export type ChatHistoryAttachment =
  | { kind: "image"; name: string | null; mediaType: string }
  | { kind: "document"; name: string; mediaType: string }
  | { kind: "placeholder"; text: string };

/** A row of a turn, with the turn's cursor. */
export interface TurnMessage extends StoredMessage {
  id: string;
  cursor: string;
}

/** A turn's row as the Observer reads it, with whose words it holds. */
export interface SpokenMessage extends TurnMessage {
  origin: MemoryOrigin;
}

/**
 * One past turn for the web chat history read — `text` is the message's
 * displayable prose. Mirrored in `@cogmo/contracts`; see that definition for
 * why tool-call cards aren't reconstructed here.
 */
export interface ChatHistoryMessage {
  id: string;
  role: MessageRole;
  text: string;
  attachments: readonly ChatHistoryAttachment[];
  /** On a user's row, the inbound messages (`emit`'s ids) its turn answers. */
  inboundIds?: readonly string[];
  /** On a turn's user row and reply rows, its stream key. */
  turn?: string;
  /** On a user's row, its turn still owes the reply. */
  running?: true;
  /**
   * On a turn's reply rows, the ids of the tool calls whose cards stand with
   * its text: its own, and those of the turn's textless rows after it, or
   * before it when it is the turn's first with text.
   */
  toolUseIds?: readonly string[];
}

/**
 * A conversation's append-only record of its turns: the `messages` rows and
 * what was derived from them and must replay byte-stable — compaction
 * summaries, turn contexts and system prompt snapshots.
 */
export interface TranscriptStore {
  /** Insert a message (user or assistant). Returns the new message ID. `profileId` + `model` stamp the turn snapshot (see design/transport/overview.md → Profile and Model Stamping). */
  insertMessage(
    tx: Transaction,
    params: {
      conversationId: string;
      role: MessageRole;
      content: StoredContent;
      profileId: string;
      model: string;
      lastInboundMessageId: string;
      /** The batch's first inbound on a `handle-message` turn row; null on every other row. */
      firstInboundMessageId: string | null;
      inputTokens?: number;
    },
  ): Promise<{ id: string }>;

  /**
   * A pipeline stage's prompt row, by its inbound: the newest user row
   * holding no `tool_result` block and no harness-tagged block. The stage's
   * tool results and its continuation prompt are later user rows on the same
   * cursor.
   */
  findUserMessageByInbound(
    tx: Transaction,
    conversationId: string,
    inboundId: string,
  ): Promise<{ id: string; createdAt: Date } | undefined>;

  /** Whether a row of the conversation holds an image whose sent or original copy is at `path`. */
  hasImage(tx: Transaction, conversationId: string, path: string): Promise<boolean>;

  /** The conversation's user row `messageId`; undefined when it has none by that id. */
  findUserMessage(
    tx: Transaction,
    conversationId: string,
    messageId: string,
  ): Promise<{ id: string; createdAt: Date } | undefined>;

  /** The profile and model the row `messageId` is stamped with; undefined when there is none. */
  getMessageStamp(
    tx: Transaction,
    messageId: string,
  ): Promise<{ profileId: string; model: string } | undefined>;

  /** Whose words the row `messageId` holds. The id is one the caller read, so a missing row throws. */
  getMessageOrigin(tx: Transaction, messageId: string): Promise<MemoryOrigin>;

  /** The content of the row `messageId` and the model it is stamped with; undefined when there is none. */
  getMessage(
    tx: Transaction,
    messageId: string,
  ): Promise<{ content: StoredContent; model: string } | undefined>;

  /**
   * Insert multiple messages atomically in a single transaction. Returns the
   * last inserted ID. All rows share the same `profileId` + `model` snapshot.
   *
   * `lastMessageInputTokens` / `lastMessageOutputTokens` land on the **final**
   * row (the assistant's visible reply). Output is required — the fast-path
   * budget estimator (`shouldSkipCounting`) needs both, because the
   * assistant's reply is part of next turn's input. Non-final rows (tool
   * turns) get `output_tokens = -1` (sentinel: "unknown, force count").
   */
  insertMessages(
    tx: Transaction,
    params: {
      conversationId: string;
      messages: ReadonlyArray<NewMessageRow>;
      profileId: string;
      model: string;
      lastInboundMessageId: string;
      lastMessageInputTokens?: number;
      lastMessageOutputTokens: number;
    },
  ): Promise<{ id: string }>;

  /**
   * The newest assistant message answering chat input — its cursor is the
   * inbound batch the chat pipeline has consumed. Assistant messages a
   * pipeline stage wrote cursor on a `source='pipeline'` inbound and are
   * skipped: counting them would mark chat messages sent before the stage's
   * prompt as already answered.
   */
  getLastAssistantMessage(
    tx: Transaction,
    conversationId: string,
  ): Promise<{ id: string; lastInboundMessageId: string } | undefined>;

  /**
   * Each conversation whose newest chat reply created before `before`, chosen
   * as `getLastAssistantMessage` chooses it, was created after `after`, with
   * that reply's id; both bounds exclusive. Ordered by the reply's id.
   */
  listConversationsAnsweredSince(
    tx: Transaction,
    bounds: { after: Date; before: Date },
  ): Promise<ReadonlyArray<{ conversationId: string; messageId: string }>>;

  /**
   * The profiles that spoke in each of a user's turns, by the turn's cursor. A
   * cursor no message carries is absent.
   */
  listTurnSpeakers(
    tx: Transaction,
    userId: string,
    cursors: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, ReadonlyArray<string>>>;

  /**
   * A conversation's complete message history with row ids, ordered by id.
   *
   * The raw transcript, not the compacted turn view — `loadTurnHistory` layers
   * durable summaries on top of this for the LLM-facing path, while the web
   * history read takes it as-is.
   */
  listMessages(tx: Transaction, conversationId: string): Promise<ReadonlyArray<TranscriptRow>>;

  /**
   * The user rows newer than `afterMessageId` (any row when `null`) with
   * their cursors, ordered by id: the batches no reply has answered yet.
   */
  listUserRowsAfter(
    tx: Transaction,
    params: { conversationId: string; afterMessageId: string | null },
  ): Promise<ReadonlyArray<TurnMessage>>;

  /** When a message was written. The id is one the caller read, so a missing row throws. */
  getMessageCreatedAt(tx: Transaction, id: string): Promise<Date>;

  /** The rows of the conversation's turns with these cursors, ordered by id: what the Observer renders. */
  listTurnMessages(
    tx: Transaction,
    conversationId: string,
    cursors: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<SpokenMessage>>;

  /**
   * The cursor of the newest assistant row older than `beforeMessageId`: the
   * turn answered last before a turn whose first row is `beforeMessageId`.
   */
  findAnsweredCursorBefore(
    tx: Transaction,
    conversationId: string,
    beforeMessageId: string,
  ): Promise<string | undefined>;

  /**
   * Widest durable summary for a conversation, or undefined when it has never
   * been compacted. The turn loader replaces every message up to and including
   * `throughMessageId` with this text; the Observer deliberately does not read
   * it, so fact extraction still sees the complete transcript.
   */
  getLatestSummary(tx: Transaction, conversationId: string): Promise<CompactionSummary | undefined>;

  /** The conversation's summary through `throughMessageId`: at most one, by its unique key. */
  getSummaryThrough(
    tx: Transaction,
    conversationId: string,
    throughMessageId: string,
  ): Promise<CompactionSummary | undefined>;

  /**
   * Store a turn's context, or return the one already stored for this message.
   * The message id is the idempotency key of the render step: a retry that
   * re-runs a committed insert gets the first attempt's text back, so the turn
   * sends the bytes later turns will load. `kind` reports which it was.
   */
  insertOrRecoverTurnContext(
    tx: Transaction,
    params: StoredTurnContext,
  ): Promise<{ kind: "new" | "recovered"; row: StoredTurnContext }>;

  /** The turn context stored for the user row `messageId`, by its unique key. */
  getTurnContext(tx: Transaction, messageId: string): Promise<StoredTurnContext | undefined>;

  /**
   * The stored turn contexts of a conversation's messages newer than
   * `afterMessageId` (every message when `null`), in no particular order: the
   * contexts of the rows `getHistoryAfter` / `listMessages` return.
   */
  listTurnContexts(
    tx: Transaction,
    conversationId: string,
    afterMessageId: string | null,
  ): Promise<ReadonlyArray<StoredTurnContext>>;

  /** The conversation's current epoch: the snapshot opened latest in the transcript. */
  getLatestSystemPromptSnapshot(
    tx: Transaction,
    conversationId: string,
  ): Promise<SystemPromptSnapshot | undefined>;

  /** The epoch the row `openedBy` opened in the conversation, by its unique key. */
  findSystemPromptSnapshot(
    tx: Transaction,
    conversationId: string,
    openedBy: string,
  ): Promise<SystemPromptSnapshot | undefined>;

  getSystemPromptSnapshot(tx: Transaction, id: string): Promise<SystemPromptSnapshot | undefined>;

  /**
   * Store the snapshot a turn opens, or return the one already stored for that
   * turn. `(conversationId, openedBy)` is the opening step's idempotency key: a
   * retry that re-runs a committed insert gets the first attempt's row back.
   * `kind` reports which arm ran, so what the opening counts is counted once.
   */
  insertOrRecoverSystemPromptSnapshot(
    tx: Transaction,
    params: Omit<SystemPromptSnapshot, "id" | "createdAt">,
  ): Promise<{ kind: "new" | "recovered"; row: SystemPromptSnapshot }>;

  /**
   * Append a summary, or recover the existing row when this
   * (conversationId, throughMessageId) pair was already written.
   *
   * The pair is the idempotency key for the activity that writes it: a
   * retry that re-runs a committed insert lands on the conflict arm rather
   * than appending a second row for the same span. `kind` reports which arm
   * ran, so a caller can tell a fresh compaction from a replayed one.
   */
  insertOrRecoverSummary(
    tx: Transaction,
    params: {
      conversationId: string;
      summary: string;
      throughMessageId: string;
      messagesSummarized: number;
      model: string;
      source: SummarySourceValue;
    },
  ): Promise<{ kind: "new" | "recovered"; row: CompactionSummary }>;

  /**
   * Messages of a conversation newer than `afterMessageId`, ordered by id.
   * Backs the compacted turn view — the summary stands in for everything at or
   * before the cutoff. UUIDv7 ids are time-ordered, so the `>` comparison is
   * an ordering predicate, not just an identity one.
   */
  getHistoryAfter(
    tx: Transaction,
    conversationId: string,
    afterMessageId: string,
  ): Promise<ReadonlyArray<TranscriptRow>>;

  /**
   * When the conversation last moved: its newest message of any role or, when
   * later, the newest scheduled skill's result in it, which the user may be
   * about to answer. `undefined` when it has no messages, whatever results it holds.
   */
  getLastMessageTime(tx: Transaction, conversationId: string): Promise<Date | undefined>;

  /** {@link getLastMessageTime} of each conversation, one with no messages left out. */
  getLastMessageTimes(
    tx: Transaction,
    conversationIds: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, Date>>;

  /**
   * The scheduled skills' results in the conversation that no turn has shown,
   * or that the turn of user row `turnRowId` has: the newest
   * `SKILL_RESULTS_SHOWN`, and how many are older. One still being
   * sent waits for a later turn, which knows how the send ended. A private
   * profile's result is for a turn of that profile alone: the conversation can
   * change its profile while a turn of another is prepared.
   */
  listUnshownSkillResults(
    tx: Transaction,
    params: { conversationId: string; turnRowId: string; profileId: string },
  ): Promise<UnshownSkillResults>;

  /**
   * Record that the turn of user row `messageId` shows these results, oldest
   * first, and with `older` that it counts every one before them that
   * `listUnshownSkillResults` lists; one another turn has stays its.
   */
  markSkillResultsShown(
    tx: Transaction,
    params: {
      conversationId: string;
      profileId: string;
      messageId: string;
      ids: ReadonlyArray<string>;
      older: boolean;
    },
  ): Promise<void>;

  /** Every scheduled skill's result in the conversation, oldest first. */
  listSkillResults(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<Pick<SkillResult, "id" | "skillName" | "text">>>;

  /**
   * Get `{ inputTokens, outputTokens }` from the most recent assistant
   * message, for the fast-path budget estimator. Returns `undefined` if no
   * assistant row exists. The inner `inputTokens` may be `null` (column was
   * never written for legacy rows) or the actual integer; `-1` is the
   * pre-migration sentinel for `outputTokens`. The fast path treats both
   * as "unknown → force count".
   */
  getLastTokens(
    tx: Transaction,
    conversationId: string,
  ): Promise<
    | {
        inputTokens: number | null;
        outputTokens: number;
      }
    | undefined
  >;
}

export class DrizzleTranscriptStore implements TranscriptStore {
  async insertMessage(
    tx: Transaction,
    params: {
      conversationId: string;
      role: MessageRole;
      content: StoredContent;
      profileId: string;
      model: string;
      lastInboundMessageId: string;
      firstInboundMessageId: string | null;
      inputTokens?: number;
    },
  ): Promise<{ id: string }> {
    return single(
      await tx
        .insert(messages)
        .values({
          conversationId: params.conversationId,
          role: params.role,
          content: params.content,
          profileId: params.profileId,
          origin: await writtenOrigin(tx, params),
          model: params.model,
          lastInboundMessageId: params.lastInboundMessageId,
          firstInboundMessageId: params.firstInboundMessageId,
          ...(params.inputTokens != null && { inputTokens: params.inputTokens }),
          // Singular insert is only used for user rows (and the orchestrator's
          // initial synthesized user message) — they never have an output
          // count. Sentinel -1 tells the fast path "unknown, force count" if
          // this row were ever the most-recent assistant (it isn't).
          outputTokens: UNKNOWN_OUTPUT_TOKENS,
        })
        .returning({ id: messages.id }),
    );
  }

  async findUserMessageByInbound(
    tx: Transaction,
    conversationId: string,
    inboundId: string,
  ): Promise<{ id: string; createdAt: Date } | undefined> {
    // Drizzle has no operator for a JSON path, so the predicate is raw; the
    // path is `isTurnRowContent`'s rule, bound as a parameter.
    const rows = await tx
      .select({ id: messages.id, createdAt: messages.createdAt })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.lastInboundMessageId, inboundId),
          eq(messages.role, "user"),
          not(sql`jsonb_path_exists(${messages.content}, ${NOT_TURN_ROW_JSONPATH}::jsonpath)`),
        ),
      )
      .orderBy(desc(messages.id))
      .limit(1);
    return rows[0];
  }

  async hasImage(tx: Transaction, conversationId: string, path: string): Promise<boolean> {
    // Drizzle's `arrayContains` would bind the partial block through the
    // column's schema, which refuses it, so the containment is raw.
    const holds = (block: object) =>
      sql`${messages.content} @> ${JSON.stringify([{ type: "image_ref", ...block }])}::jsonb`;
    const rows = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          or(holds({ path }), holds({ original: { path } })),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async findUserMessage(
    tx: Transaction,
    conversationId: string,
    messageId: string,
  ): Promise<{ id: string; createdAt: Date } | undefined> {
    const rows = await tx
      .select({ id: messages.id, createdAt: messages.createdAt })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.id, messageId),
          eq(messages.role, "user"),
        ),
      );
    return rows[0];
  }

  async getMessageStamp(
    tx: Transaction,
    messageId: string,
  ): Promise<{ profileId: string; model: string } | undefined> {
    const rows = await tx
      .select({ profileId: messages.profileId, model: messages.model })
      .from(messages)
      .where(eq(messages.id, messageId));
    return rows[0];
  }

  async getMessageOrigin(tx: Transaction, messageId: string): Promise<MemoryOrigin> {
    const rows = await tx
      .select({ origin: messages.origin })
      .from(messages)
      .where(eq(messages.id, messageId));
    return originFrom(single(rows).origin);
  }

  async getMessage(
    tx: Transaction,
    messageId: string,
  ): Promise<{ content: StoredContent; model: string } | undefined> {
    const rows = await tx
      .select({ content: messages.content, model: messages.model })
      .from(messages)
      .where(eq(messages.id, messageId));
    return rows[0];
  }

  async insertMessages(
    tx: Transaction,
    params: {
      conversationId: string;
      messages: ReadonlyArray<NewMessageRow>; // must be non-empty
      profileId: string;
      model: string;
      lastInboundMessageId: string;
      lastMessageInputTokens?: number;
      lastMessageOutputTokens: number;
    },
  ): Promise<{ id: string }> {
    if (params.messages.length === 0) {
      throw new Error("insertMessages requires at least one message");
    }
    const lastIdx = params.messages.length - 1;
    const origin = await writtenOrigin(tx, params);
    const values = R.map(params.messages, (msg, i) => ({
      conversationId: params.conversationId,
      role: msg.role,
      content: msg.content,
      profileId: params.profileId,
      origin,
      model: params.model,
      lastInboundMessageId: params.lastInboundMessageId,
      transcriptHead: msg.transcriptHead ?? null,
      ...(i === lastIdx &&
        params.lastMessageInputTokens != null && {
          inputTokens: params.lastMessageInputTokens,
        }),
      // Intermediate tool turns get the sentinel — only the final assistant
      // row carries the real aggregated outputTokens for the fast path.
      outputTokens: i === lastIdx ? params.lastMessageOutputTokens : UNKNOWN_OUTPUT_TOKENS,
    }));
    const rows = await tx.insert(messages).values(values).returning({ id: messages.id });
    const last = R.last(rows);
    if (!last) throw new Error("insertMessages: no rows returned");
    return last;
  }

  async listTurnSpeakers(
    tx: Transaction,
    userId: string,
    cursors: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, ReadonlyArray<string>>> {
    const spoke: Array<{ cursor: string; profileId: string }> = [];
    for (const some of R.chunk(cursors, CURSORS_PER_QUERY)) {
      const rows = await tx
        .selectDistinct({ cursor: messages.lastInboundMessageId, profileId: messages.profileId })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(and(eq(conversations.userId, userId), inArray(messages.lastInboundMessageId, some)))
        .orderBy(asc(messages.profileId));
      spoke.push(...rows);
    }
    return new Map(
      R.entries(R.groupBy(spoke, (s) => s.cursor)).map(([cursor, rows]) => [
        cursor,
        rows.map((r) => r.profileId),
      ]),
    );
  }

  async getLastAssistantMessage(
    tx: Transaction,
    conversationId: string,
  ): Promise<{ id: string; lastInboundMessageId: string } | undefined> {
    const rows = await tx
      .select({
        id: messages.id,
        lastInboundMessageId: messages.lastInboundMessageId,
      })
      .from(messages)
      // Left join: the cursor is not a foreign key, and a row whose cursor has
      // no inbound (fixtures, pruned buffers) is still a chat turn.
      .leftJoin(inboundMessages, eq(inboundMessages.id, messages.lastInboundMessageId))
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.role, "assistant"),
          or(isNull(inboundMessages.source), ne(inboundMessages.source, "pipeline")),
        ),
      )
      .orderBy(desc(messages.id))
      .limit(1);
    return rows[0];
  }

  async listConversationsAnsweredSince(
    tx: Transaction,
    bounds: { after: Date; before: Date },
  ): Promise<ReadonlyArray<{ conversationId: string; messageId: string }>> {
    const { after, before } = bounds;
    // Only a conversation with an assistant row in the window can have its
    // newest chat reply there.
    const active = tx
      .selectDistinct({ conversationId: messages.conversationId })
      .from(messages)
      .where(
        and(
          eq(messages.role, "assistant"),
          gt(messages.createdAt, after),
          lt(messages.createdAt, before),
        ),
      );
    // Each one's newest chat reply before `before`, as `getLastAssistantMessage`
    // reads it; `after` bounds that reply alone, so an older reply in the
    // window never stands in for a newer one out of it.
    const newest = tx
      .selectDistinctOn([messages.conversationId], {
        conversationId: messages.conversationId,
        messageId: messages.id,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .leftJoin(inboundMessages, eq(inboundMessages.id, messages.lastInboundMessageId))
      .where(
        and(
          inArray(messages.conversationId, active),
          eq(messages.role, "assistant"),
          or(isNull(inboundMessages.source), ne(inboundMessages.source, "pipeline")),
          lt(messages.createdAt, before),
        ),
      )
      .orderBy(messages.conversationId, desc(messages.id))
      .as("newest_reply");
    return tx
      .select({ conversationId: newest.conversationId, messageId: newest.messageId })
      .from(newest)
      .where(gt(newest.createdAt, after))
      .orderBy(asc(newest.messageId));
  }

  async listMessages(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<TranscriptRow>> {
    return tx
      .select(TRANSCRIPT_ROW)
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(asc(messages.id));
  }

  async getLatestSummary(
    tx: Transaction,
    conversationId: string,
  ): Promise<CompactionSummary | undefined> {
    const rows = await tx
      .select()
      .from(conversationSummaries)
      .where(eq(conversationSummaries.conversationId, conversationId))
      // Widest coverage, not last inserted — see the table's schema comment.
      .orderBy(desc(conversationSummaries.throughMessageId))
      .limit(1);
    return rows[0];
  }

  async getSummaryThrough(
    tx: Transaction,
    conversationId: string,
    throughMessageId: string,
  ): Promise<CompactionSummary | undefined> {
    const [row] = await tx
      .select()
      .from(conversationSummaries)
      .where(
        and(
          eq(conversationSummaries.conversationId, conversationId),
          eq(conversationSummaries.throughMessageId, throughMessageId),
        ),
      );
    return row;
  }

  async insertOrRecoverSummary(
    tx: Transaction,
    params: {
      conversationId: string;
      summary: string;
      throughMessageId: string;
      messagesSummarized: number;
      model: string;
      source: SummarySourceValue;
    },
  ): Promise<{ kind: "new" | "recovered"; row: CompactionSummary }> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(conversationSummaries)
      .values(params)
      .onConflictDoUpdate({
        target: [conversationSummaries.conversationId, conversationSummaries.throughMessageId],
        set: { throughMessageId: params.throughMessageId },
      })
      .returning({
        ...getTableColumns(conversationSummaries),
        inserted: sql<boolean>`(xmax = 0)`,
      });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "new" : "recovered", row };
  }

  async insertOrRecoverTurnContext(
    tx: Transaction,
    params: StoredTurnContext,
  ): Promise<{ kind: "new" | "recovered"; row: StoredTurnContext }> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const { inserted, ...row } = single(
      await tx
        .insert(turnContexts)
        .values(params)
        .onConflictDoUpdate({
          target: turnContexts.messageId,
          set: { messageId: params.messageId },
        })
        .returning({
          messageId: turnContexts.messageId,
          rendered: turnContexts.rendered,
          context: turnContexts.context,
          inserted: sql<boolean>`(xmax = 0)`,
        }),
    );
    return { kind: inserted ? "new" : "recovered", row };
  }

  async getTurnContext(tx: Transaction, messageId: string): Promise<StoredTurnContext | undefined> {
    const [row] = await tx
      .select({
        messageId: turnContexts.messageId,
        rendered: turnContexts.rendered,
        context: turnContexts.context,
      })
      .from(turnContexts)
      .where(eq(turnContexts.messageId, messageId));
    return row;
  }

  async listTurnContexts(
    tx: Transaction,
    conversationId: string,
    afterMessageId: string | null,
  ): Promise<ReadonlyArray<StoredTurnContext>> {
    return tx
      .select({
        messageId: turnContexts.messageId,
        rendered: turnContexts.rendered,
        context: turnContexts.context,
      })
      .from(turnContexts)
      .innerJoin(messages, eq(messages.id, turnContexts.messageId))
      .where(
        and(
          eq(messages.conversationId, conversationId),
          afterMessageId === null ? undefined : gt(messages.id, afterMessageId),
        ),
      );
  }

  async getLatestSystemPromptSnapshot(
    tx: Transaction,
    conversationId: string,
  ): Promise<SystemPromptSnapshot | undefined> {
    const rows = await tx
      .select()
      .from(systemPromptSnapshots)
      .where(eq(systemPromptSnapshots.conversationId, conversationId))
      .orderBy(desc(systemPromptSnapshots.openedBy))
      .limit(1);
    return rows[0];
  }

  async findSystemPromptSnapshot(
    tx: Transaction,
    conversationId: string,
    openedBy: string,
  ): Promise<SystemPromptSnapshot | undefined> {
    const [row] = await tx
      .select()
      .from(systemPromptSnapshots)
      .where(
        and(
          eq(systemPromptSnapshots.conversationId, conversationId),
          eq(systemPromptSnapshots.openedBy, openedBy),
        ),
      );
    return row;
  }

  async getSystemPromptSnapshot(
    tx: Transaction,
    id: string,
  ): Promise<SystemPromptSnapshot | undefined> {
    const [row] = await tx
      .select()
      .from(systemPromptSnapshots)
      .where(eq(systemPromptSnapshots.id, id));
    return row;
  }

  async insertOrRecoverSystemPromptSnapshot(
    tx: Transaction,
    params: Omit<SystemPromptSnapshot, "id" | "createdAt">,
  ): Promise<{ kind: "new" | "recovered"; row: SystemPromptSnapshot }> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(systemPromptSnapshots)
      .values(params)
      .onConflictDoUpdate({
        target: [systemPromptSnapshots.conversationId, systemPromptSnapshots.openedBy],
        set: { openedBy: params.openedBy },
      })
      .returning({
        ...getTableColumns(systemPromptSnapshots),
        inserted: sql<boolean>`(xmax = 0)`,
      });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "new" : "recovered", row };
  }

  async listUserRowsAfter(
    tx: Transaction,
    params: { conversationId: string; afterMessageId: string | null },
  ): Promise<ReadonlyArray<TurnMessage>> {
    const { conversationId, afterMessageId } = params;
    return tx
      .select({
        id: messages.id,
        role: messages.role,
        content: messages.content,
        cursor: messages.lastInboundMessageId,
      })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.role, "user"),
          afterMessageId === null ? undefined : gt(messages.id, afterMessageId),
        ),
      )
      .orderBy(asc(messages.id));
  }

  async getMessageCreatedAt(tx: Transaction, id: string): Promise<Date> {
    const rows = await tx
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(eq(messages.id, id));
    return single(rows).createdAt;
  }

  async listTurnMessages(
    tx: Transaction,
    conversationId: string,
    cursors: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<SpokenMessage>> {
    if (cursors.length === 0) return [];
    const rows = await tx
      .select({
        id: messages.id,
        role: messages.role,
        content: messages.content,
        cursor: messages.lastInboundMessageId,
        origin: messages.origin,
      })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          inArray(messages.lastInboundMessageId, [...cursors]),
        ),
      )
      .orderBy(asc(messages.id));
    return rows.map((row) => ({ ...row, origin: originFrom(row.origin) }));
  }

  async findAnsweredCursorBefore(
    tx: Transaction,
    conversationId: string,
    beforeMessageId: string,
  ): Promise<string | undefined> {
    const rows = await tx
      .select({ cursor: messages.lastInboundMessageId })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.role, "assistant"),
          lt(messages.id, beforeMessageId),
        ),
      )
      .orderBy(desc(messages.id))
      .limit(1);
    return rows[0]?.cursor;
  }

  async getHistoryAfter(
    tx: Transaction,
    conversationId: string,
    afterMessageId: string,
  ): Promise<ReadonlyArray<TranscriptRow>> {
    return tx
      .select(TRANSCRIPT_ROW)
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), gt(messages.id, afterMessageId)))
      .orderBy(asc(messages.id));
  }

  async getLastMessageTime(tx: Transaction, conversationId: string): Promise<Date | undefined> {
    return (await this.getLastMessageTimes(tx, [conversationId])).get(conversationId);
  }

  async listUnshownSkillResults(
    tx: Transaction,
    params: { conversationId: string; turnRowId: string; profileId: string },
  ): Promise<UnshownSkillResults> {
    const { conversationId, turnRowId, profileId } = params;
    const listed = and(
      settledResultFor(tx, { conversationId, profileId }),
      or(isNull(skillRunMessages.shownMessageId), eq(skillRunMessages.shownMessageId, turnRowId)),
    );
    const rows = await tx
      .select({
        id: skillRunMessages.id,
        skillName: skills.name,
        text: skillRunMessages.text,
        status: skillRunMessages.status,
        createdAt: skillRunMessages.createdAt,
      })
      .from(skillRunMessages)
      .innerJoin(skillRuns, eq(skillRuns.id, skillRunMessages.runId))
      .innerJoin(skills, eq(skills.id, skillRuns.skillId))
      .where(listed)
      .orderBy(desc(skillRunMessages.id))
      .limit(SKILL_RESULTS_SHOWN);
    const total =
      rows.length < SKILL_RESULTS_SHOWN ? rows.length : await tx.$count(skillRunMessages, listed);
    return {
      conversationId,
      profileId,
      latest: rows.reverse().map(({ status, text, ...row }) => ({
        ...row,
        text: placedText(row.id, text),
        delivered: status === "sent",
      })),
      older: total - rows.length,
    };
  }

  async markSkillResultsShown(
    tx: Transaction,
    params: {
      conversationId: string;
      profileId: string;
      messageId: string;
      ids: ReadonlyArray<string>;
      older: boolean;
    },
  ): Promise<void> {
    const [first] = params.ids;
    // The shown ones by id alone: their profile may have turned private since they were read.
    const shown = and(
      inArray(skillRunMessages.id, [...params.ids]),
      inArray(skillRunMessages.status, ["sent", "failed"]),
    );
    const told =
      params.older && first !== undefined
        ? or(shown, and(lt(skillRunMessages.id, first), settledResultFor(tx, params)))
        : shown;
    await tx
      .update(skillRunMessages)
      .set({ shownMessageId: params.messageId })
      .where(and(told, isNull(skillRunMessages.shownMessageId)));
  }

  async listSkillResults(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<Pick<SkillResult, "id" | "skillName" | "text">>> {
    const rows = await tx
      .select({
        id: skillRunMessages.id,
        skillName: skills.name,
        text: skillRunMessages.text,
      })
      .from(skillRunMessages)
      .innerJoin(skillRuns, eq(skillRuns.id, skillRunMessages.runId))
      .innerJoin(skills, eq(skills.id, skillRuns.skillId))
      .where(eq(skillRunMessages.conversationId, conversationId))
      .orderBy(asc(skillRunMessages.id));
    return rows.map((row) => ({ ...row, text: placedText(row.id, row.text) }));
  }

  async getLastMessageTimes(
    tx: Transaction,
    conversationIds: ReadonlyArray<string>,
  ): Promise<ReadonlyMap<string, Date>> {
    // One index entry per conversation, however long it is.
    const last = tx
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(eq(messages.conversationId, conversations.id))
      .orderBy(desc(messages.id))
      .limit(1)
      .as("last");
    const rows = await tx
      .select({ conversationId: conversations.id, createdAt: last.createdAt })
      .from(conversations)
      .crossJoinLateral(last)
      .where(inArray(conversations.id, [...conversationIds]));
    const results = await tx
      .select({
        conversationId: skillRunMessages.conversationId,
        createdAt: max(skillRunMessages.createdAt),
      })
      .from(skillRunMessages)
      .where(inArray(skillRunMessages.conversationId, [...conversationIds]))
      .groupBy(skillRunMessages.conversationId);
    const lastResult = new Map(results.map((row) => [row.conversationId, row.createdAt]));
    return new Map(
      rows.map(({ conversationId, createdAt }) => {
        const result = lastResult.get(conversationId);
        return [conversationId, result && result > createdAt ? result : createdAt];
      }),
    );
  }

  async getLastTokens(
    tx: Transaction,
    conversationId: string,
  ): Promise<
    | {
        inputTokens: number | null;
        outputTokens: number;
      }
    | undefined
  > {
    const rows = await tx
      .select({
        inputTokens: messages.inputTokens,
        outputTokens: messages.outputTokens,
      })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.role, "assistant")))
      .orderBy(desc(messages.id))
      .limit(1);
    return rows[0];
  }
}

/**
 * A scheduled skill's result in the conversation whose send has ended and that
 * a turn of the profile may be told of: a private profile's, its own alone.
 */
function settledResultFor(
  tx: Transaction,
  { conversationId, profileId }: { conversationId: string; profileId: string },
) {
  return and(
    eq(skillRunMessages.conversationId, conversationId),
    inArray(skillRunMessages.status, ["sent", "failed"]),
    inArray(
      skillRunMessages.runId,
      tx
        .select({ id: skillRuns.id })
        .from(skillRuns)
        .innerJoin(profiles, eq(profiles.id, skillRuns.runAsProfileId))
        .where(or(eq(profiles.id, profileId), eq(profiles.private, false))),
    ),
  );
}

/** The text of a result that is in a conversation (`chk_skill_run_messages_placed`). */
function placedText(id: string, text: string | null): string {
  if (text === null) throw new Error(`skill run message ${id} is placed with no text`);
  return text;
}

/** Whose words a row its profile writes now holds, as the row records it. */
async function writtenOrigin(
  tx: Transaction,
  row: { conversationId: string; profileId: string },
): Promise<string | null> {
  const { conversationUserId, ...profile } = single(
    await tx
      .select({
        conversationUserId: conversations.userId,
        userId: profiles.userId,
        profileClass: profiles.profileClass,
      })
      .from(conversations)
      .innerJoin(profiles, eq(profiles.id, row.profileId))
      .where(eq(conversations.id, row.conversationId)),
  );
  return recordedOrigin(speakerOrigin(profile, conversationUserId));
}
