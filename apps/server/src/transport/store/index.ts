import { and, asc, desc, eq, inArray, lt, ne, not, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { JsonValue } from "type-fest";
import {
  type InboundContent,
  previewInboundText,
} from "../../agent/conversation/inbound-content.js";
// Cross-module read: scheduled-task fire routing needs conversations.{user_id, profile_id}
// joined to channel_sessions. Per AGENTS.md → Store Pattern, store impls may import
// any schema; the access boundary is the TransportStore interface.
import { aliases, conversations, messages } from "../../agent/store/schema.js";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { NOT_TURN_ROW_JSONPATH } from "../../llm/content.js";
import type { FinishedOriginal, NormalizedImageResult } from "../attachment-original.js";
import { isClientAddress } from "../direct/client-address.js";
import {
  type DirectClientStore,
  DrizzleDirectClientStore,
  notAtRevokedClient,
} from "./direct-clients.js";
import { type DirectReplyStore, DrizzleDirectReplyStore } from "./direct-replies.js";
import { type DirectStatusStore, DrizzleDirectStatusStore } from "./direct-status.js";
import { DrizzleReplyDeliveryStore, type ReplyDeliveryStore } from "./reply-deliveries.js";
import { mayGetOwedReply } from "./reply-sessions.js";
import {
  ACTIVE_SESSION,
  type AttachmentOriginalState,
  type AttachmentRejection,
  attachmentOriginals,
  type BufferedInboundEntry,
  boundaryPending,
  type ChannelIdentityMode,
  type ChannelSessionReceive,
  type ChannelSessionStatus,
  channelSessions,
  channels,
  chatDefaultProfiles,
  FIXED_IDENTITY_CHANNEL,
  inboundMessages,
  userIdentities,
} from "./schema.js";
import { notAtTelegramGroup } from "./telegram-groups.js";

export * from "./direct-clients.js";
export * from "./direct-replies.js";
export * from "./direct-status.js";
export * from "./reply-deliveries.js";

export interface Session {
  id: string;
  channelId: string;
  platformAddress: string;
  conversationId: string;
  status: ChannelSessionStatus;
  receive: ChannelSessionReceive;
}

/** An address's active session, with when it was opened. */
export interface ActiveSession extends Session {
  openedAt: Date;
}

export type CloseSessionOutcome =
  { kind: "closed" } | { kind: "stale"; status: ChannelSessionStatus } | { kind: "not_found" };

export interface SwapSessionOutcome {
  /** The new active session, as inserted. */
  session: Session;
  /** The sessions the swap closed — none when the address was free. */
  closedIds: ReadonlyArray<string>;
}

export type CloseActiveSessionOutcome = { kind: "closed"; sessionId: string } | { kind: "none" };

/**
 * Discriminated input for `persistInbound`. `user` rows carry their
 * originating session FK; `scheduled` and `pipeline` rows carry an idempotency
 * key.
 */
export type PersistInboundParams =
  | {
      source: "user";
      channelSessionId: string;
      conversationId: string;
      content: InboundContent;
      platformTs: Date;
    }
  | {
      source: "scheduled";
      idempotencyKey: string;
      conversationId: string;
      content: InboundContent;
      platformTs: Date;
    }
  | {
      /**
       * A pipeline stage's prompt. `idempotencyKey` carries the stage
       * cursor `pipeline:<runId>:<stageId>:<iteration>` — the same unique
       * idempotency column scheduled fires use, namespaced so the two key
       * spaces cannot collide.
       */
      source: "pipeline";
      idempotencyKey: string;
      conversationId: string;
      content: InboundContent;
      platformTs: Date;
    };

/** A chat of the user's on the profile, from `findReachableChannelsForUserProfile`. */
export interface ReachableChannel {
  channelId: string;
  /** `channels.type` — lets callers require a channel with a given capability. */
  channelType: string;
  platformAddress: string;
  receive: ChannelSessionReceive;
  /** The chat's active session: its conversation and when it opened; null with none. */
  current: { sessionId: string; conversationId: string; openedAt: Date } | null;
}

export type { BufferedInboundEntry };

/**
 * Snapshot of the most-recently-closed prior conversation on a chat — used by
 * the adapter to decide whether to fire a boundary-resume prompt. Returned by
 * `peekPriorClosedConversation` when (a) a closed session exists on this
 * address and (b) its conversation accumulated enough user turns to be worth
 * asking about. `firstUserSnippet` is a short text excerpt of the first user
 * turn (≤ the cap the caller passed) used for the Resume button label.
 */
export interface PriorClosedConversation {
  conversationId: string;
  userTurnCount: number;
  lastMessageAt: Date | null;
  alias: string | null;
  firstUserSnippet: string | null;
}

/**
 * A `channels` row as `getAllChannels` returns it; `getChannelByType` omits
 * `type`. `credentials` is opaque ciphertext in raw `jsonb()`, which Drizzle
 * infers as `unknown`, so both reads cast it to the `JsonValue` the adapter
 * wire format depends on.
 */
export interface ChannelRow {
  id: string;
  type: string;
  credentials: JsonValue;
  identityMode: ChannelIdentityMode;
}

/** A held boundary-prompt row — see schema.ts → boundary_pending. */
export interface BoundaryPendingRow {
  id: string;
  channelId: string;
  platformAddress: string;
  platformUserHandle: string;
  priorConversationId: string;
  promptMessageId: string;
  bufferedInbounds: ReadonlyArray<BufferedInboundEntry>;
  expiresAt: Date;
  createdAt: Date;
}

/** A `user` inbound a Direct client sent under its key, as a replay compares it. */
export interface KeyedInbound {
  id: string;
  conversationId: string;
  content: InboundContent;
  platformTs: Date;
  /** The `platform_address` of the session it arrived on. */
  platformAddress: string;
}

/** The chat a turn's message was sent in. */
export interface TurnChat {
  channelType: string;
  platformAddress: string;
  identityMode: ChannelIdentityMode;
}

export interface TransportStore
  extends DirectClientStore,
    DirectReplyStore,
    DirectStatusStore,
    ReplyDeliveryStore {
  /** List all channels. */
  getAllChannels(tx: Transaction): Promise<ReadonlyArray<ChannelRow>>;

  /** The oldest channel of `type` by `id` (UUIDv7); `type` is not unique. */
  getChannelByType(tx: Transaction, type: string): Promise<Omit<ChannelRow, "type"> | undefined>;

  /** The channel's `identity_mode`, or `undefined` when no channel has `channelId`. */
  getChannelIdentityMode(
    tx: Transaction,
    channelId: string,
  ): Promise<ChannelIdentityMode | undefined>;

  /** The chat each message a turn took came from, newest first; one with no session has none. */
  listTurnChats(tx: Transaction, turnId: string): Promise<ReadonlyArray<TurnChat>>;

  /** Create a channel. */
  createChannel(
    tx: Transaction,
    params: {
      type: string;
      credentials: JsonValue;
      identityMode: ChannelIdentityMode;
    },
  ): Promise<{ id: string }>;

  /**
   * Keyed insert of a single-owner (`fixed`) channel of `type` on
   * `uq_channels_fixed_type` (`.agents/rules/store-pattern.md` → Keyed inserts):
   * a repeated `type` returns the stored channel's id as `recovered`.
   */
  insertOrRecoverFixedChannel(
    tx: Transaction,
    type: string,
  ): Promise<{ kind: "new" | "recovered"; id: string }>;

  /** The address's active session, if any. */
  resolveSession(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<ActiveSession | undefined>;

  /**
   * The `close` transition: `active → closed`, conditional on the row still
   * being `active`. `stale` carries the status the row holds instead.
   */
  closeSession(tx: Transaction, sessionId: string): Promise<CloseSessionOutcome>;

  /**
   * A session row under a share lock. A close that commits after this
   * transaction's snapshot raises `40001` here instead of going unseen, so
   * the transactor's retry reads the closed row — `emit`'s guard against
   * writing an inbound past a swap or rotation, and a scheduled fire's against
   * posting to a conversation its chat has left.
   */
  lockSession(tx: Transaction, sessionId: string): Promise<Session | undefined>;

  /**
   * The `close` transition keyed on the address: close its active session,
   * if any, in one conditional UPDATE — no lookup for a concurrent swap or
   * rotation to go stale against.
   */
  closeActiveSession(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<CloseActiveSessionOutcome>;

  /**
   * The write behind every open (design/transport/sessions.md → Lifecycle):
   * close every active row on `(channelId, platformAddress)` — at most one,
   * by `uq_sessions_active_address` — and insert the new active one, in the
   * caller's transaction. The new session continues none, so a reply owed to
   * the one it closed stops ({@link moveSession} is the open that carries it).
   * The insert is keyed on that index (`.agents/rules/store-pattern.md` →
   * Keyed inserts), so a row another transaction opened after this one's
   * snapshot raises `40001` rather than `23505`, and the transactor's retry
   * closes it.
   */
  swapSession(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
    newParams: { conversationId: string; receive: ChannelSessionReceive },
  ): Promise<SwapSessionOutcome>;

  /**
   * {@link swapSession} for a system move, one the user didn't ask for: the new
   * session continues the one it closed, so the replies still owed to the chat
   * follow it. Continues none when the address had no active session.
   */
  moveSession(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
    newParams: { conversationId: string; receive: ChannelSessionReceive },
  ): Promise<SwapSessionOutcome>;

  /**
   * Persist a raw inbound message. The `source` discriminator selects which
   * additional fields must be supplied:
   *   - `'user'` → `channelSessionId` (originating session).
   *   - `'scheduled'` → `idempotencyKey` (idempotency key
   *     `${taskId}:${scheduledFor}`; UNIQUE WHERE NOT NULL).
   *   - `'pipeline'` → `idempotencyKey` (idempotency key
   *     `pipeline:${runId}:${stageId}:${iteration}`; same UNIQUE).
   * The DB check constraint enforces this; the type narrows it at the
   * call site.
   */
  persistInbound(tx: Transaction, params: PersistInboundParams): Promise<{ id: string }>;

  /**
   * Look up a `scheduled` or `pipeline` inbound by its idempotency key, or
   * `undefined` when none was persisted. Lets a retried fire or stage prompt
   * reuse the row its committed attempt wrote.
   */
  findInboundByIdempotencyKey(
    tx: Transaction,
    idempotencyKey: string,
  ): Promise<{ id: string; conversationId: string } | undefined>;

  /** The conversation's newest committed inbound a chat turn batches (not `pipeline`), or null with none. */
  getNewestInboundId(tx: Transaction, conversationId: string): Promise<string | null>;

  /** The `user` inbound holding `idempotencyKey`, with its session's address, or `undefined`. */
  findKeyedUserInbound(tx: Transaction, idempotencyKey: string): Promise<KeyedInbound | undefined>;

  /**
   * Insert a `user` inbound under `idempotencyKey` with `ON CONFLICT DO
   * UPDATE` and a no-op SET: `inserted` is false when the key's row already
   * existed, which is returned instead. Under REPEATABLE READ a conflict with
   * a row committed after the snapshot raises `40001`.
   */
  insertKeyedUserInbound(
    tx: Transaction,
    params: {
      channelSessionId: string;
      conversationId: string;
      content: InboundContent;
      platformTs: Date;
      idempotencyKey: string;
    },
  ): Promise<{ id: string; inserted: boolean }>;

  /**
   * {@link insertKeyedUserInbound} for a pipeline stage's prompt: `exempt`,
   * since no chat turn batches it.
   */
  insertKeyedPipelineInbound(
    tx: Transaction,
    params: {
      conversationId: string;
      content: InboundContent;
      platformTs: Date;
      idempotencyKey: string;
    },
  ): Promise<{ id: string; inserted: boolean }>;

  /** Get a session by ID, whatever its status; {@link getReplySession} decides whether it may be sent a reply. */
  getSession(tx: Transaction, sessionId: string): Promise<Session | undefined>;

  /** The session while it may still get a reply owed to it (`mayGetOwedReply`), active or moved along. */
  getReplySession(tx: Transaction, sessionId: string): Promise<Session | undefined>;

  /** A conversation's active sessions, a revoked Direct client's and a Telegram group's left out. */
  getActiveSessionsForConversation(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<Session>>;

  /** Get distinct channel types for a conversation's active sessions, in name order. */
  getActiveChannelTypes(tx: Transaction, conversationId: string): Promise<ReadonlyArray<string>>;

  /**
   * {@link getActiveChannelTypes}, with the channels of the chats that sent
   * these inbound rows and still get the reply (`getSourceSessions`).
   */
  getReplyChannelTypes(
    tx: Transaction,
    params: { conversationId: string; inboundIds: ReadonlyArray<string> },
  ): Promise<ReadonlyArray<string>>;

  /**
   * Smallest `voice_max_reply_chars` across the conversation's active channels
   * and the channel of `sessionId`, the session the clip goes to, whose chat
   * may have been moved off the conversation; null when neither exists. The
   * orchestrator uses this as a TTS cap — replies above the cap are skipped
   * (text already streamed). See design/voice.md → "Edge cases & policies".
   */
  getVoiceMaxReplyChars(
    tx: Transaction,
    to: { conversationId: string; sessionId: string },
  ): Promise<number | null>;

  /** The sessions that sent these inbound rows (source routing) and may still get the reply (`mayGetOwedReply`). */
  getSourceSessions(
    tx: Transaction,
    params: { conversationId: string; inboundIds: ReadonlyArray<string> },
  ): Promise<ReadonlyArray<Session>>;

  /**
   * The chats that sent these inbound rows and whose user has since left:
   * none of the sessions they sent from may still get the reply. A Web UI
   * tab (`receive: "all"`) is not a chat: its stream may only have dropped.
   */
  findLeftChats(
    tx: Transaction,
    params: { conversationId: string; inboundIds: ReadonlyArray<string> },
  ): Promise<ReadonlyArray<{ channelId: string; platformAddress: string }>>;

  /** Find active sessions with receive='all' for a conversation, a Telegram group's left out. */
  getReceiveAllSessions(tx: Transaction, conversationId: string): Promise<ReadonlyArray<Session>>;

  /** The user a platform handle maps to on a channel: a `fixed` channel's wildcard identity if it has one, else the handle's own row. */
  resolveUser(
    tx: Transaction,
    channelId: string,
    platformHandle: string,
  ): Promise<{ userId: string } | undefined>;

  /**
   * `resolveUser` with the matched `user_identities` row, for callers that
   * record who acted (`skill_deploys.approved_by`).
   */
  resolveIdentity(
    tx: Transaction,
    channelId: string,
    platformHandle: string,
  ): Promise<{ identityId: string; userId: string } | undefined>;

  /** Create a wildcard identity for a channel. */
  createWildcardIdentity(
    tx: Transaction,
    params: { userId: string; channelId: string },
  ): Promise<{ id: string }>;

  /** Create an explicit (non-wildcard) identity for a user on a channel. */
  createIdentity(
    tx: Transaction,
    params: {
      userId: string;
      channelId: string;
      platformHandle: string;
    },
  ): Promise<{ id: string }>;

  /**
   * Look up the per-chat default profile for `(channelId, platformAddress)`.
   * Returns the profile id when a row exists, else `undefined`. The Transport
   * uses this to seed `createConversation` when the caller didn't pass an
   * explicit profile.
   */
  getChatDefaultProfile(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<{ profileId: string } | undefined>;

  /**
   * Upsert the per-chat default profile. Same `(channelId, platformAddress)`
   * key as `getChatDefaultProfile` — second call with a different profile
   * overwrites the first.
   */
  setChatDefaultProfile(
    tx: Transaction,
    params: { channelId: string; platformAddress: string; profileId: string },
  ): Promise<void>;

  /**
   * Delete the per-chat default profile binding. Idempotent — a no-op when
   * no row exists.
   */
  clearChatDefaultProfile(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<void>;

  /** Update channel credentials (e.g., token rotation). */
  updateChannelCredentials(
    tx: Transaction,
    channelId: string,
    credentials: JsonValue,
  ): Promise<void>;

  /** Remove a channel and its sessions/identities. */
  removeChannel(tx: Transaction, channelId: string): Promise<void>;

  /**
   * Every reachable channel for `(userId, profileId)`, distinct on `(channelId,
   * platformAddress)` with the `receive` mode of its active row, else its newest. Closed sessions are
   * included — a `/end`-ed Telegram chat is still reachable, the rotation just
   * opens a fresh session against the same `(channelId, platformAddress)`. A
   * revoked Direct client's addresses are not: nobody can read what is sent
   * there. A Telegram group is not either, nor a chat whose newest session is
   * on a group's conversation: these callers send private text no member asked
   * for. Nor is an address another profile or user is active at. A `receive:
   * "all"` address is a Web UI tab, which chooses the conversation it shows and
   * may be closed for good, so tabs are returned only for a user no other
   * channel reaches.
   */
  findReachableChannelsForUserProfile(
    tx: Transaction,
    userId: string,
    profileId: string,
  ): Promise<ReadonlyArray<ReachableChannel>>;

  /**
   * Look up the most-recently-closed conversation for `(channelId, address)`
   * and return its snapshot only if it accumulated `>= minUserTurns` user
   * messages. Returns `undefined` when there's no prior session, the prior
   * session is still active (resolveSession would have returned it), or the
   * prior wasn't substantial enough to be worth resuming. `snippetMaxChars`
   * caps the rendered first-user-message excerpt length.
   */
  peekPriorClosedConversation(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
    minUserTurns: number,
    snippetMaxChars: number,
  ): Promise<PriorClosedConversation | undefined>;

  /**
   * Create a held boundary-prompt row. `bufferedInbounds` carries the first
   * inbound that triggered the hold; subsequent arrivals append via
   * `appendBoundaryBuffer`. The UNIQUE (channel_id, platform_address)
   * constraint surfaces concurrent attempts as a constraint violation —
   * callers handle that via `getBoundaryPendingByAddress` first.
   */
  createBoundaryPending(
    tx: Transaction,
    params: {
      channelId: string;
      platformAddress: string;
      platformUserHandle: string;
      priorConversationId: string;
      promptMessageId: string;
      bufferedInbounds: ReadonlyArray<BufferedInboundEntry>;
      expiresAt: Date;
    },
  ): Promise<{ id: string }>;

  /** Fetch a pending boundary for the given chat, or undefined when none. */
  getBoundaryPendingByAddress(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<BoundaryPendingRow | undefined>;

  /** Fetch by primary key — used by the resolve path after a callback tap. */
  getBoundaryPendingById(tx: Transaction, id: string): Promise<BoundaryPendingRow | undefined>;

  /**
   * Append a buffered inbound to an existing hold. Single SQL UPDATE using
   * Postgres' JSONB `||` operator — no read-modify-write, so concurrent
   * appends on the same row don't race regardless of isolation level or
   * caller assumptions about per-chat mutexes. Safe under webhook
   * deployments and multi-process adapters that bypass the in-process
   * dispatch mutex.
   */
  appendBoundaryBuffer(tx: Transaction, id: string, entry: BufferedInboundEntry): Promise<void>;

  /** Delete a resolved boundary row. */
  deleteBoundaryPending(tx: Transaction, id: string): Promise<void>;

  /**
   * Boundary rows whose `expires_at` is older than `cutoff`. The janitor
   * cron passes `cutoff = now() - grace` so it only sees rows the
   * in-flight waiter has had time to handle. Returned rows carry
   * `channelId` because `resolveBoundary` needs to know which channel's
   * deps closure to use (the janitor runs across all channels). At most
   * `limit` rows, oldest `expires_at` first.
   */
  listExpiredBoundaryPending(
    tx: Transaction,
    cutoff: Date,
    limit: number,
  ): Promise<ReadonlyArray<{ id: string; channelId: string; platformAddress: string }>>;

  /**
   * none → `decoding`, or a `decoding` record a crashed attempt left →
   * `decoding` with one more attempt: `claimed` with the attempt's number
   * (1 on insert). A `ready` or `rejected` record comes back as `existing`.
   */
  claimAttachmentDecode(
    tx: Transaction,
    originalPath: string,
  ): Promise<
    { kind: "claimed"; attempt: number } | { kind: "existing"; original: FinishedOriginal }
  >;

  /**
   * `decoding` → `ready` with the decode's result. `stale` when the record
   * is no longer `decoding`, returning it as it stands; `absent` when
   * another attempt's abandon deleted it.
   */
  finishAttachmentDecode(
    tx: Transaction,
    originalPath: string,
    result: NormalizedImageResult,
  ): Promise<
    { kind: "finished" } | { kind: "stale"; original: FinishedOriginal } | { kind: "absent" }
  >;

  /** The original's record when no attempt is decoding it; null when it has none or is `decoding`. */
  findFinishedAttachmentOriginal(
    tx: Transaction,
    originalPath: string,
  ): Promise<FinishedOriginal | null>;

  /** `decoding` → deleted, so a retry decodes again; `stale` when the record isn't `decoding`. */
  abandonAttachmentDecode(
    tx: Transaction,
    originalPath: string,
  ): Promise<{ kind: "abandoned" } | { kind: "stale" }>;

  /**
   * none or `ready` → `rejected` with `rejection` for each of `originalPaths`:
   * a provider refused a request carrying them. A `decoding` or `rejected`
   * record is left as it is. Returns how many records transitioned.
   */
  rejectAttachmentOriginals(
    tx: Transaction,
    originalPaths: ReadonlyArray<string>,
    rejection: AttachmentRejection,
  ): Promise<number>;

  /** Which of `originalPaths` a provider rejected. */
  listRejectedAttachmentOriginals(
    tx: Transaction,
    originalPaths: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<string>>;
}

/**
 * Render a one-line excerpt of a `messages.content` value for UI labels.
 * Strings are truncated directly; ContentBlock arrays surface the first
 * text block's prefix. Non-text-only content (image-only turn, etc.)
 * resolves to `null` — the caller should fall back to alias or timestamp.
 */
function snippetFromMessageContent(
  content: string | ReadonlyArray<{ type: string; text?: string }>,
  maxChars: number,
): string | null {
  if (typeof content === "string") {
    return truncate(previewInboundText(content.trim()), maxChars);
  }
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      const trimmed = block.text.trim();
      if (trimmed.length > 0) return truncate(previewInboundText(trimmed), maxChars);
    }
  }
  return null;
}

function truncate(s: string, maxChars: number): string {
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

const ATTACHMENT_ORIGINAL_COLUMNS = {
  originalPath: attachmentOriginals.originalPath,
  state: attachmentOriginals.state,
  result: attachmentOriginals.result,
};

/**
 * A record read after an attempt's transition didn't apply. Invariant: it
 * isn't `decoding` (the transition's guard), and the CHECKs give `ready` a
 * result.
 */
function finishedOriginal(row: {
  originalPath: string;
  state: AttachmentOriginalState;
  result: NormalizedImageResult | null;
}): FinishedOriginal {
  return match(row)
    .with({ state: "ready", result: P.nonNullable }, ({ result }) => ({
      state: "ready" as const,
      result,
    }))
    .with({ state: "rejected" }, () => ({ state: "rejected" as const }))
    .otherwise(({ state }) => {
      throw new Error(`attachment original ${row.originalPath} is ${state} after its transition`);
    });
}

/**
 * Whether someone can read what is sent to the address: a Direct address
 * outside a client's has no feed. A channel type this build has no adapter
 * for counts: setup creates none, and its liveness check always warns.
 */
export function hasReader({ channelType, platformAddress }: ReachableChannel): boolean {
  return channelType !== "direct" || isClientAddress(platformAddress);
}

export class DrizzleTransportStore implements TransportStore {
  readonly #directClients = new DrizzleDirectClientStore();

  readonly insertDirectClient = this.#directClients.insertDirectClient.bind(this.#directClients);
  readonly rotateDirectClientToken = this.#directClients.rotateDirectClientToken.bind(
    this.#directClients,
  );
  readonly revokeDirectClient = this.#directClients.revokeDirectClient.bind(this.#directClients);
  readonly closeDirectClientSessions = this.#directClients.closeDirectClientSessions.bind(
    this.#directClients,
  );
  readonly listDirectClients = this.#directClients.listDirectClients.bind(this.#directClients);
  readonly lockActiveDirectClient = this.#directClients.lockActiveDirectClient.bind(
    this.#directClients,
  );
  readonly findActiveDirectClient = this.#directClients.findActiveDirectClient.bind(
    this.#directClients,
  );

  readonly #directReplies = new DrizzleDirectReplyStore();

  readonly appendDirectReply = this.#directReplies.appendDirectReply.bind(this.#directReplies);
  readonly probeDirectReply = this.#directReplies.probeDirectReply.bind(this.#directReplies);
  readonly listDirectReplies = this.#directReplies.listDirectReplies.bind(this.#directReplies);
  readonly listExpiredDirectReplies = this.#directReplies.listExpiredDirectReplies.bind(
    this.#directReplies,
  );
  readonly deleteDirectReply = this.#directReplies.deleteDirectReply.bind(this.#directReplies);

  readonly #directStatus = new DrizzleDirectStatusStore();

  readonly findClientInbound = this.#directStatus.findClientInbound.bind(this.#directStatus);
  readonly findNewestTurnHolding = this.#directStatus.findNewestTurnHolding.bind(
    this.#directStatus,
  );
  readonly findTurnReply = this.#directStatus.findTurnReply.bind(this.#directStatus);

  readonly #replyDeliveries = new DrizzleReplyDeliveryStore();

  readonly insertReplyDeliveries = this.#replyDeliveries.insertReplyDeliveries.bind(
    this.#replyDeliveries,
  );
  readonly listOwedReplyDeliveries = this.#replyDeliveries.listOwedReplyDeliveries.bind(
    this.#replyDeliveries,
  );
  readonly getReplyDelivery = this.#replyDeliveries.getReplyDelivery.bind(this.#replyDeliveries);
  readonly settleReplyDelivery = this.#replyDeliveries.settleReplyDelivery.bind(
    this.#replyDeliveries,
  );

  async getAllChannels(tx: Transaction): Promise<ReadonlyArray<ChannelRow>> {
    // Cast for `credentials`: see `ChannelRow`.
    return tx
      .select({
        id: channels.id,
        type: channels.type,
        credentials: channels.credentials,
        identityMode: channels.identityMode,
      })
      .from(channels) as Promise<ReadonlyArray<ChannelRow>>;
  }

  async getChannelByType(
    tx: Transaction,
    type: string,
  ): Promise<Omit<ChannelRow, "type"> | undefined> {
    const rows = await tx
      .select({
        id: channels.id,
        identityMode: channels.identityMode,
        credentials: channels.credentials,
      })
      .from(channels)
      .where(eq(channels.type, type))
      .orderBy(asc(channels.id))
      .limit(1);
    // Cast for `credentials`: see `ChannelRow`.
    return rows[0] as Omit<ChannelRow, "type"> | undefined;
  }

  async getChannelIdentityMode(
    tx: Transaction,
    channelId: string,
  ): Promise<ChannelIdentityMode | undefined> {
    const rows = await tx
      .select({ identityMode: channels.identityMode })
      .from(channels)
      .where(eq(channels.id, channelId));
    return rows[0]?.identityMode;
  }

  async listTurnChats(tx: Transaction, turnId: string): Promise<ReadonlyArray<TurnChat>> {
    return tx
      .select({
        channelType: channels.type,
        platformAddress: channelSessions.platformAddress,
        identityMode: channels.identityMode,
      })
      .from(inboundMessages)
      .innerJoin(channelSessions, eq(channelSessions.id, inboundMessages.channelSessionId))
      .innerJoin(channels, eq(channels.id, channelSessions.channelId))
      .where(eq(inboundMessages.turnId, turnId))
      .orderBy(desc(inboundMessages.id));
  }

  async createChannel(
    tx: Transaction,
    params: {
      type: string;
      credentials: JsonValue;
      identityMode: ChannelIdentityMode;
    },
  ): Promise<{ id: string }> {
    return single(await tx.insert(channels).values(params).returning({ id: channels.id }));
  }

  async insertOrRecoverFixedChannel(
    tx: Transaction,
    type: string,
  ): Promise<{ kind: "new" | "recovered"; id: string }> {
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(channels)
      .values({ type, credentials: {}, identityMode: "fixed" })
      .onConflictDoUpdate({
        target: channels.type,
        targetWhere: FIXED_IDENTITY_CHANNEL,
        set: { type },
      })
      .returning({ id: channels.id, inserted: sql<boolean>`(xmax = 0)` });
    const { id, inserted } = single(rows);
    return { kind: inserted ? "new" : "recovered", id };
  }

  async resolveSession(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<ActiveSession | undefined> {
    const rows = await tx
      .select({
        id: channelSessions.id,
        channelId: channelSessions.channelId,
        platformAddress: channelSessions.platformAddress,
        conversationId: channelSessions.conversationId,
        status: channelSessions.status,
        receive: channelSessions.receive,
        openedAt: channelSessions.createdAt,
      })
      .from(channelSessions)
      .where(
        and(
          eq(channelSessions.channelId, channelId),
          eq(channelSessions.platformAddress, platformAddress),
          eq(channelSessions.status, "active"),
        ),
      );
    return rows[0];
  }

  /**
   * Keyed insert of the address's active row: see
   * `.agents/rules/store-pattern.md` → Keyed inserts.
   */
  async #insertActiveSession(
    tx: Transaction,
    params: {
      channelId: string;
      platformAddress: string;
      conversationId: string;
      receive: ChannelSessionReceive;
      continuesSessionId: string | null;
    },
  ): Promise<{ session: Session; inserted: boolean }> {
    const rows = await tx
      .insert(channelSessions)
      .values({ ...params, status: "active" })
      .onConflictDoUpdate({
        target: [channelSessions.channelId, channelSessions.platformAddress],
        targetWhere: ACTIVE_SESSION,
        set: { channelId: params.channelId },
      })
      .returning({
        id: channelSessions.id,
        channelId: channelSessions.channelId,
        platformAddress: channelSessions.platformAddress,
        conversationId: channelSessions.conversationId,
        status: channelSessions.status,
        receive: channelSessions.receive,
        inserted: sql<boolean>`(xmax = 0)`,
      });
    const { inserted, ...session } = single(rows);
    return { session, inserted };
  }

  async closeActiveSession(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<CloseActiveSessionOutcome> {
    const closed = await tx
      .update(channelSessions)
      .set({ status: "closed" })
      .where(
        and(
          eq(channelSessions.channelId, channelId),
          eq(channelSessions.platformAddress, platformAddress),
          eq(channelSessions.status, "active"),
        ),
      )
      .returning({ id: channelSessions.id });
    const row = closed[0];
    return row ? { kind: "closed", sessionId: row.id } : { kind: "none" };
  }

  async lockSession(tx: Transaction, sessionId: string): Promise<Session | undefined> {
    const rows = await tx
      .select({
        id: channelSessions.id,
        channelId: channelSessions.channelId,
        platformAddress: channelSessions.platformAddress,
        conversationId: channelSessions.conversationId,
        status: channelSessions.status,
        receive: channelSessions.receive,
      })
      .from(channelSessions)
      .where(eq(channelSessions.id, sessionId))
      .for("share");
    return rows[0];
  }

  async closeSession(tx: Transaction, sessionId: string): Promise<CloseSessionOutcome> {
    // Conditional transition; an empty RETURNING is either a row in another
    // status or no row, which the follow-up read tells apart.
    const closed = await tx
      .update(channelSessions)
      .set({ status: "closed" })
      .where(and(eq(channelSessions.id, sessionId), eq(channelSessions.status, "active")))
      .returning({ id: channelSessions.id });
    if (closed.length > 0) return { kind: "closed" };
    const rows = await tx
      .select({ status: channelSessions.status })
      .from(channelSessions)
      .where(eq(channelSessions.id, sessionId));
    const row = rows[0];
    return row ? { kind: "stale", status: row.status } : { kind: "not_found" };
  }

  async swapSession(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
    newParams: { conversationId: string; receive: ChannelSessionReceive },
  ): Promise<SwapSessionOutcome> {
    return this.#replaceSession(tx, channelId, platformAddress, newParams, () => null);
  }

  async moveSession(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
    newParams: { conversationId: string; receive: ChannelSessionReceive },
  ): Promise<SwapSessionOutcome> {
    return this.#replaceSession(
      tx,
      channelId,
      platformAddress,
      newParams,
      (closed) => closed.continuesSessionId ?? closed.id,
    );
  }

  /** Close the address's active session and insert the new one, which continues what `continues` makes of the closed one. */
  async #replaceSession(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
    newParams: { conversationId: string; receive: ChannelSessionReceive },
    continues: (closed: { id: string; continuesSessionId: string | null }) => string | null,
  ): Promise<SwapSessionOutcome> {
    const closed = await tx
      .update(channelSessions)
      .set({ status: "closed" })
      .where(
        and(
          eq(channelSessions.channelId, channelId),
          eq(channelSessions.platformAddress, platformAddress),
          eq(channelSessions.status, "active"),
        ),
      )
      .returning({
        id: channelSessions.id,
        continuesSessionId: channelSessions.continuesSessionId,
      });
    const [replaced] = closed;
    const { session, inserted } = await this.#insertActiveSession(tx, {
      channelId,
      platformAddress,
      ...newParams,
      continuesSessionId: replaced === undefined ? null : continues(replaced),
    });
    if (!inserted) {
      // The close above freed the address within this transaction, so the
      // insert can only land on a row this transaction's snapshot cannot
      // see — a state the row lock and `40001` rule out.
      throw new Error(`session ${session.id} was active at the address after its close`);
    }
    return { session, closedIds: closed.map((row) => row.id) };
  }

  async persistInbound(tx: Transaction, params: PersistInboundParams): Promise<{ id: string }> {
    // A chat inbound waits for a turn; a pipeline stage's prompt is no turn's
    // (chk_inbound_batch_exempt).
    const row =
      params.source === "user"
        ? {
            source: "user" as const,
            channelSessionId: params.channelSessionId,
            conversationId: params.conversationId,
            content: params.content,
            platformTs: params.platformTs,
            batchStatus: "pending" as const,
          }
        : {
            source: params.source,
            idempotencyKey: params.idempotencyKey,
            conversationId: params.conversationId,
            content: params.content,
            platformTs: params.platformTs,
            batchStatus: params.source === "pipeline" ? ("exempt" as const) : ("pending" as const),
          };
    return single(
      await tx.insert(inboundMessages).values(row).returning({ id: inboundMessages.id }),
    );
  }

  async findInboundByIdempotencyKey(
    tx: Transaction,
    idempotencyKey: string,
  ): Promise<{ id: string; conversationId: string } | undefined> {
    const rows = await tx
      .select({ id: inboundMessages.id, conversationId: inboundMessages.conversationId })
      .from(inboundMessages)
      .where(eq(inboundMessages.idempotencyKey, idempotencyKey))
      .limit(1);
    return rows[0];
  }

  async findKeyedUserInbound(
    tx: Transaction,
    idempotencyKey: string,
  ): Promise<KeyedInbound | undefined> {
    const [row] = await tx
      .select({
        id: inboundMessages.id,
        conversationId: inboundMessages.conversationId,
        content: inboundMessages.content,
        platformTs: inboundMessages.platformTs,
        platformAddress: channelSessions.platformAddress,
      })
      .from(inboundMessages)
      .innerJoin(channelSessions, eq(channelSessions.id, inboundMessages.channelSessionId))
      .where(
        and(eq(inboundMessages.idempotencyKey, idempotencyKey), eq(inboundMessages.source, "user")),
      );
    return row;
  }

  async insertKeyedUserInbound(
    tx: Transaction,
    params: {
      channelSessionId: string;
      conversationId: string;
      content: InboundContent;
      platformTs: Date;
      idempotencyKey: string;
    },
  ): Promise<{ id: string; inserted: boolean }> {
    return this.#insertKeyedInbound(tx, { ...params, source: "user", batchStatus: "pending" });
  }

  async insertKeyedPipelineInbound(
    tx: Transaction,
    params: {
      conversationId: string;
      content: InboundContent;
      platformTs: Date;
      idempotencyKey: string;
    },
  ): Promise<{ id: string; inserted: boolean }> {
    return this.#insertKeyedInbound(tx, { ...params, source: "pipeline", batchStatus: "exempt" });
  }

  async #insertKeyedInbound(
    tx: Transaction,
    row: typeof inboundMessages.$inferInsert & { idempotencyKey: string },
  ): Promise<{ id: string; inserted: boolean }> {
    return single(
      await tx
        .insert(inboundMessages)
        .values(row)
        .onConflictDoUpdate({
          target: inboundMessages.idempotencyKey,
          targetWhere: sql`idempotency_key IS NOT NULL`,
          set: { idempotencyKey: row.idempotencyKey },
        })
        .returning({ id: inboundMessages.id, inserted: sql<boolean>`(xmax = 0)` }),
    );
  }

  async getNewestInboundId(tx: Transaction, conversationId: string): Promise<string | null> {
    const rows = await tx
      .select({ id: inboundMessages.id })
      .from(inboundMessages)
      .where(
        and(
          eq(inboundMessages.conversationId, conversationId),
          ne(inboundMessages.source, "pipeline"),
        ),
      )
      .orderBy(desc(inboundMessages.id))
      .limit(1);
    return rows[0]?.id ?? null;
  }

  async getSession(tx: Transaction, sessionId: string): Promise<Session | undefined> {
    const rows = await tx
      .select({
        id: channelSessions.id,
        channelId: channelSessions.channelId,
        platformAddress: channelSessions.platformAddress,
        conversationId: channelSessions.conversationId,
        status: channelSessions.status,
        receive: channelSessions.receive,
      })
      .from(channelSessions)
      .where(eq(channelSessions.id, sessionId))
      .limit(1);
    return rows[0];
  }

  async getReplySession(tx: Transaction, sessionId: string): Promise<Session | undefined> {
    const rows = await tx
      .select({
        id: channelSessions.id,
        channelId: channelSessions.channelId,
        platformAddress: channelSessions.platformAddress,
        conversationId: channelSessions.conversationId,
        status: channelSessions.status,
        receive: channelSessions.receive,
      })
      .from(channelSessions)
      .where(and(eq(channelSessions.id, sessionId), mayGetOwedReply(tx)));
    return rows[0];
  }

  async getActiveSessionsForConversation(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<Session>> {
    return tx
      .select({
        id: channelSessions.id,
        channelId: channelSessions.channelId,
        platformAddress: channelSessions.platformAddress,
        conversationId: channelSessions.conversationId,
        status: channelSessions.status,
        receive: channelSessions.receive,
      })
      .from(channelSessions)
      .where(
        and(
          eq(channelSessions.conversationId, conversationId),
          eq(channelSessions.status, "active"),
          notAtRevokedClient(tx),
          notAtTelegramGroup(tx),
        ),
      );
  }

  async getActiveChannelTypes(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<string>> {
    return this.getReplyChannelTypes(tx, { conversationId, inboundIds: [] });
  }

  async getReplyChannelTypes(
    tx: Transaction,
    params: { conversationId: string; inboundIds: ReadonlyArray<string> },
  ): Promise<ReadonlyArray<string>> {
    const sources = await this.getSourceSessions(tx, params);
    const rows = await tx
      .selectDistinct({ type: channels.type })
      .from(channelSessions)
      .innerJoin(channels, eq(channelSessions.channelId, channels.id))
      .where(
        or(
          and(
            eq(channelSessions.conversationId, params.conversationId),
            eq(channelSessions.status, "active"),
            notAtTelegramGroup(tx),
          ),
          inArray(
            channelSessions.id,
            sources.map(({ id }) => id),
          ),
        ),
      )
      .orderBy(asc(channels.type));
    return rows.map((r) => r.type);
  }

  async getVoiceMaxReplyChars(
    tx: Transaction,
    to: { conversationId: string; sessionId: string },
  ): Promise<number | null> {
    const rows = await tx
      .select({ cap: channels.voiceMaxReplyChars })
      .from(channelSessions)
      .innerJoin(channels, eq(channelSessions.channelId, channels.id))
      .where(
        or(
          eq(channelSessions.id, to.sessionId),
          and(
            eq(channelSessions.conversationId, to.conversationId),
            eq(channelSessions.status, "active"),
          ),
        ),
      );
    const first = rows[0];
    if (!first) return null;
    // Take the smallest cap across active channels — the most-restrictive
    // wins so a session on a strict-budget channel doesn't get a long
    // voice clip just because another session permits it.
    return rows.reduce((min, r) => Math.min(min, r.cap), first.cap);
  }

  async getSourceSessions(
    tx: Transaction,
    params: { conversationId: string; inboundIds: ReadonlyArray<string> },
  ): Promise<ReadonlyArray<Session>> {
    if (params.inboundIds.length === 0) return [];
    const conditions = [
      eq(inboundMessages.conversationId, params.conversationId),
      inArray(inboundMessages.id, [...params.inboundIds]),
      mayGetOwedReply(tx),
      ne(channelSessions.receive, "none"),
    ];
    return tx
      .selectDistinctOn([channelSessions.id], {
        id: channelSessions.id,
        channelId: channelSessions.channelId,
        platformAddress: channelSessions.platformAddress,
        conversationId: channelSessions.conversationId,
        status: channelSessions.status,
        receive: channelSessions.receive,
      })
      .from(inboundMessages)
      .innerJoin(channelSessions, eq(inboundMessages.channelSessionId, channelSessions.id))
      .where(and(...conditions));
  }

  async findLeftChats(
    tx: Transaction,
    params: { conversationId: string; inboundIds: ReadonlyArray<string> },
  ): Promise<ReadonlyArray<{ channelId: string; platformAddress: string }>> {
    if (params.inboundIds.length === 0) return [];
    const sources = await tx
      .selectDistinctOn([channelSessions.id], {
        channelId: channelSessions.channelId,
        platformAddress: channelSessions.platformAddress,
        stays: sql<boolean>`${mayGetOwedReply(tx)}`,
      })
      .from(inboundMessages)
      .innerJoin(channelSessions, eq(inboundMessages.channelSessionId, channelSessions.id))
      .where(
        and(
          eq(inboundMessages.conversationId, params.conversationId),
          inArray(inboundMessages.id, [...params.inboundIds]),
          ne(channelSessions.receive, "all"),
        ),
      );
    return R.pipe(
      sources,
      R.groupBy(({ channelId, platformAddress }) => `${channelId}:${platformAddress}`),
      R.values(),
      R.filter((sessions) => sessions.every(({ stays }) => !stays)),
      R.map(([{ channelId, platformAddress }]) => ({ channelId, platformAddress })),
    );
  }

  async getReceiveAllSessions(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<Session>> {
    return tx
      .select({
        id: channelSessions.id,
        channelId: channelSessions.channelId,
        platformAddress: channelSessions.platformAddress,
        conversationId: channelSessions.conversationId,
        status: channelSessions.status,
        receive: channelSessions.receive,
      })
      .from(channelSessions)
      .where(
        and(
          eq(channelSessions.conversationId, conversationId),
          eq(channelSessions.status, "active"),
          eq(channelSessions.receive, "all"),
          notAtTelegramGroup(tx),
        ),
      );
  }

  async resolveUser(
    tx: Transaction,
    channelId: string,
    platformHandle: string,
  ): Promise<{ userId: string } | undefined> {
    const identity = await this.resolveIdentity(tx, channelId, platformHandle);
    return identity && { userId: identity.userId };
  }

  async resolveIdentity(
    tx: Transaction,
    channelId: string,
    platformHandle: string,
  ): Promise<{ identityId: string; userId: string } | undefined> {
    const columns = { identityId: userIdentities.id, userId: userIdentities.userId };
    // A wildcard row counts on a `fixed` channel only: on any other, the
    // handles are the allowlist (design/transport/identity.md).
    const wildcard = await tx
      .select(columns)
      .from(userIdentities)
      .innerJoin(channels, eq(channels.id, userIdentities.channelId))
      .where(
        and(
          eq(userIdentities.channelId, channelId),
          eq(userIdentities.isWildcard, true),
          eq(channels.identityMode, "fixed"),
        ),
      )
      .limit(1);
    if (wildcard[0]) return wildcard[0];

    // Then exact match
    const exact = await tx
      .select(columns)
      .from(userIdentities)
      .where(
        and(
          eq(userIdentities.channelId, channelId),
          eq(userIdentities.platformHandle, platformHandle),
        ),
      )
      .limit(1);
    return exact[0];
  }

  async createWildcardIdentity(
    tx: Transaction,
    params: {
      userId: string;
      channelId: string;
    },
  ): Promise<{ id: string }> {
    return single(
      await tx
        .insert(userIdentities)
        .values({
          ...params,
          isWildcard: true,
          autoCreated: false,
        })
        .returning({ id: userIdentities.id }),
    );
  }

  async createIdentity(
    tx: Transaction,
    params: {
      userId: string;
      channelId: string;
      platformHandle: string;
    },
  ): Promise<{ id: string }> {
    return single(
      await tx
        .insert(userIdentities)
        .values({
          userId: params.userId,
          channelId: params.channelId,
          platformHandle: params.platformHandle,
          isWildcard: false,
          autoCreated: false,
        })
        .returning({ id: userIdentities.id }),
    );
  }

  async getChatDefaultProfile(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<{ profileId: string } | undefined> {
    const rows = await tx
      .select({ profileId: chatDefaultProfiles.profileId })
      .from(chatDefaultProfiles)
      .where(
        and(
          eq(chatDefaultProfiles.channelId, channelId),
          eq(chatDefaultProfiles.platformAddress, platformAddress),
        ),
      )
      .limit(1);
    return rows[0];
  }

  async setChatDefaultProfile(
    tx: Transaction,
    params: { channelId: string; platformAddress: string; profileId: string },
  ): Promise<void> {
    await tx
      .insert(chatDefaultProfiles)
      .values(params)
      .onConflictDoUpdate({
        target: [chatDefaultProfiles.channelId, chatDefaultProfiles.platformAddress],
        set: { profileId: params.profileId },
      });
  }

  async clearChatDefaultProfile(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<void> {
    await tx
      .delete(chatDefaultProfiles)
      .where(
        and(
          eq(chatDefaultProfiles.channelId, channelId),
          eq(chatDefaultProfiles.platformAddress, platformAddress),
        ),
      );
  }

  async updateChannelCredentials(
    tx: Transaction,
    channelId: string,
    credentials: JsonValue,
  ): Promise<void> {
    await tx.update(channels).set({ credentials }).where(eq(channels.id, channelId));
  }

  async removeChannel(tx: Transaction, channelId: string): Promise<void> {
    // Delete in FK order: inbound_messages → channel_sessions → identities → channel
    const sessionIds = await tx
      .select({ id: channelSessions.id })
      .from(channelSessions)
      .where(eq(channelSessions.channelId, channelId));
    const ids = sessionIds.map((s) => s.id);
    if (ids.length > 0) {
      await tx.delete(inboundMessages).where(inArray(inboundMessages.channelSessionId, ids));
    }
    await tx.delete(channelSessions).where(eq(channelSessions.channelId, channelId));
    await tx.delete(userIdentities).where(eq(userIdentities.channelId, channelId));
    await tx.delete(channels).where(eq(channels.id, channelId));
  }

  async peekPriorClosedConversation(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
    minUserTurns: number,
    snippetMaxChars: number,
  ): Promise<PriorClosedConversation | undefined> {
    // Most-recent session on this address — closed or otherwise. The caller
    // only invokes this after resolveSession returned null, so any active
    // row here means the resolveSession safety-net hasn't closed the stale
    // session yet (rare race); treat that as "no prior worth surfacing"
    // rather than fight the half-state.
    const sessionRows = await tx
      .select({
        conversationId: channelSessions.conversationId,
        status: channelSessions.status,
      })
      .from(channelSessions)
      .where(
        and(
          eq(channelSessions.channelId, channelId),
          eq(channelSessions.platformAddress, platformAddress),
        ),
      )
      .orderBy(desc(channelSessions.id))
      .limit(1);
    const prior = sessionRows[0];
    if (!prior || prior.status === "active") return undefined;

    const conversationId = prior.conversationId;

    // Tool results and harness prompts are `user` rows too, and no turn of the user's.
    const userCountRows = await tx
      .select({ value: sql<number>`count(*)::int` })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.role, "user"),
          not(sql`jsonb_path_exists(${messages.content}, ${NOT_TURN_ROW_JSONPATH}::jsonpath)`),
        ),
      );
    const userTurnCount = userCountRows[0]?.value ?? 0;
    if (userTurnCount < minUserTurns) return undefined;

    const lastMsgRows = await tx
      .select({ createdAt: messages.createdAt })
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(desc(messages.id))
      .limit(1);
    const lastMessageAt = lastMsgRows[0]?.createdAt ?? null;

    const aliasRows = await tx
      .select({ alias: aliases.alias })
      .from(aliases)
      .where(eq(aliases.conversationId, conversationId))
      .limit(1);
    const alias = aliasRows[0]?.alias ?? null;

    const firstRows = await tx
      .select({ content: messages.content })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.role, "user")))
      .orderBy(messages.id)
      .limit(1);
    const firstUserSnippet = firstRows[0]
      ? snippetFromMessageContent(firstRows[0].content, snippetMaxChars)
      : null;

    return {
      conversationId,
      userTurnCount,
      lastMessageAt,
      alias,
      firstUserSnippet,
    };
  }

  async createBoundaryPending(
    tx: Transaction,
    params: {
      channelId: string;
      platformAddress: string;
      platformUserHandle: string;
      priorConversationId: string;
      promptMessageId: string;
      bufferedInbounds: ReadonlyArray<BufferedInboundEntry>;
      expiresAt: Date;
    },
  ): Promise<{ id: string }> {
    return single(
      await tx
        .insert(boundaryPending)
        .values({
          channelId: params.channelId,
          platformAddress: params.platformAddress,
          platformUserHandle: params.platformUserHandle,
          priorConversationId: params.priorConversationId,
          promptMessageId: params.promptMessageId,
          bufferedInbounds: [...params.bufferedInbounds],
          expiresAt: params.expiresAt,
        })
        .returning({ id: boundaryPending.id }),
    );
  }

  async getBoundaryPendingByAddress(
    tx: Transaction,
    channelId: string,
    platformAddress: string,
  ): Promise<BoundaryPendingRow | undefined> {
    const rows = await tx
      .select()
      .from(boundaryPending)
      .where(
        and(
          eq(boundaryPending.channelId, channelId),
          eq(boundaryPending.platformAddress, platformAddress),
        ),
      )
      .limit(1);
    return rows[0];
  }

  async getBoundaryPendingById(
    tx: Transaction,
    id: string,
  ): Promise<BoundaryPendingRow | undefined> {
    const rows = await tx.select().from(boundaryPending).where(eq(boundaryPending.id, id)).limit(1);
    return rows[0];
  }

  async appendBoundaryBuffer(
    tx: Transaction,
    id: string,
    entry: BufferedInboundEntry,
  ): Promise<void> {
    // Atomic JSONB-array concatenation: `existing || [entry]`. Postgres
    // resolves this on the server side — no select-then-update window,
    // race-free regardless of isolation level. UPDATE on a missing id
    // matches zero rows and is a no-op (matches the prior
    // getBoundaryPendingById-then-skip behaviour).
    await tx
      .update(boundaryPending)
      .set({
        bufferedInbounds: sql`${boundaryPending.bufferedInbounds} || ${JSON.stringify([entry])}::jsonb`,
      })
      .where(eq(boundaryPending.id, id));
  }

  async deleteBoundaryPending(tx: Transaction, id: string): Promise<void> {
    await tx.delete(boundaryPending).where(eq(boundaryPending.id, id));
  }

  async listExpiredBoundaryPending(
    tx: Transaction,
    cutoff: Date,
    limit: number,
  ): Promise<ReadonlyArray<{ id: string; channelId: string; platformAddress: string }>> {
    return tx
      .select({
        id: boundaryPending.id,
        channelId: boundaryPending.channelId,
        platformAddress: boundaryPending.platformAddress,
      })
      .from(boundaryPending)
      .where(lt(boundaryPending.expiresAt, cutoff))
      .orderBy(asc(boundaryPending.expiresAt), asc(boundaryPending.id))
      .limit(limit);
  }

  async findReachableChannelsForUserProfile(
    tx: Transaction,
    userId: string,
    profileId: string,
  ): Promise<ReadonlyArray<ReachableChannel>> {
    // `status` is intentionally not filtered — closed sessions still
    // carry a reachable `(channelId, platformAddress)` and the rotation
    // overwrites them with a fresh active row. Nothing reads or writes
    // `expires_at` (design/transport/sessions.md → Lifecycle).
    //
    // The notExists clause excludes addresses currently bound to an
    // active session of another profile or another user. Without it,
    // rotation would close that session and send this user's text over an
    // in-flight conversation. Self-joining the same tables
    // requires aliases (`other_cs`, `other_conv`).
    const otherCs = alias(channelSessions, "other_cs");
    const otherConv = alias(conversations, "other_conv");
    const newest = await tx
      .selectDistinctOn([channelSessions.channelId, channelSessions.platformAddress], {
        sessionId: channelSessions.id,
        channelId: channelSessions.channelId,
        channelType: channels.type,
        platformAddress: channelSessions.platformAddress,
        receive: channelSessions.receive,
        status: channelSessions.status,
        conversationId: channelSessions.conversationId,
        openedAt: channelSessions.createdAt,
        isPrivate: conversations.isPrivate,
      })
      .from(channelSessions)
      .innerJoin(conversations, eq(conversations.id, channelSessions.conversationId))
      .innerJoin(channels, eq(channels.id, channelSessions.channelId))
      .where(
        and(
          eq(conversations.userId, userId),
          eq(conversations.profileId, profileId),
          notAtTelegramGroup(tx),
          notExists(
            tx
              .select({ x: sql<number>`1` })
              .from(otherCs)
              .innerJoin(otherConv, eq(otherConv.id, otherCs.conversationId))
              .where(
                and(
                  eq(otherCs.channelId, channelSessions.channelId),
                  eq(otherCs.platformAddress, channelSessions.platformAddress),
                  eq(otherCs.status, "active"),
                  or(ne(otherConv.userId, userId), ne(otherConv.profileId, profileId)),
                ),
              ),
          ),
          notAtRevokedClient(tx),
        ),
      )
      .orderBy(
        channelSessions.channelId,
        channelSessions.platformAddress,
        // The address's active row, whatever a clock step did to its id's order.
        desc(eq(channelSessions.status, "active")),
        desc(channelSessions.id),
      );
    const reachable = newest
      .filter((row) => row.isPrivate)
      .map(({ status, sessionId, conversationId, openedAt, isPrivate: _isPrivate, ...chat }) => ({
        ...chat,
        current: status === "active" ? { sessionId, conversationId, openedAt } : null,
      }));
    const notTabs = reachable.filter((channel) => channel.receive !== "all");
    return notTabs.some(hasReader) ? notTabs : reachable;
  }

  async claimAttachmentDecode(
    tx: Transaction,
    originalPath: string,
  ): Promise<
    { kind: "claimed"; attempt: number } | { kind: "existing"; original: FinishedOriginal }
  > {
    // Keyed insert (`.agents/rules/store-pattern.md` → Keyed inserts) whose
    // conflict arm only updates a `decoding` record; a `ready` or `rejected` one
    // returns no row.
    const [claimed] = await tx
      .insert(attachmentOriginals)
      .values({ originalPath, state: "decoding", result: null, decodeAttempts: 1 })
      .onConflictDoUpdate({
        target: attachmentOriginals.originalPath,
        set: { decodeAttempts: sql`${attachmentOriginals.decodeAttempts} + 1` },
        setWhere: eq(attachmentOriginals.state, "decoding"),
      })
      .returning({ decodeAttempts: attachmentOriginals.decodeAttempts });
    if (claimed !== undefined) return { kind: "claimed", attempt: claimed.decodeAttempts };
    // Invariant: the conflict arm skipped a row the insert collided with, and
    // only a `decoding` record is ever deleted.
    const existing = await tx
      .select(ATTACHMENT_ORIGINAL_COLUMNS)
      .from(attachmentOriginals)
      .where(eq(attachmentOriginals.originalPath, originalPath));
    return { kind: "existing", original: finishedOriginal(single(existing)) };
  }

  async finishAttachmentDecode(
    tx: Transaction,
    originalPath: string,
    result: NormalizedImageResult,
  ): Promise<
    { kind: "finished" } | { kind: "stale"; original: FinishedOriginal } | { kind: "absent" }
  > {
    const updated = await tx
      .update(attachmentOriginals)
      .set({ state: "ready", result })
      .where(
        and(
          eq(attachmentOriginals.originalPath, originalPath),
          eq(attachmentOriginals.state, "decoding"),
        ),
      )
      .returning({ id: attachmentOriginals.id });
    if (updated.length > 0) return { kind: "finished" };
    const [current] = await tx
      .select(ATTACHMENT_ORIGINAL_COLUMNS)
      .from(attachmentOriginals)
      .where(eq(attachmentOriginals.originalPath, originalPath));
    return current === undefined
      ? { kind: "absent" }
      : { kind: "stale", original: finishedOriginal(current) };
  }

  async findFinishedAttachmentOriginal(
    tx: Transaction,
    originalPath: string,
  ): Promise<FinishedOriginal | null> {
    const [row] = await tx
      .select(ATTACHMENT_ORIGINAL_COLUMNS)
      .from(attachmentOriginals)
      .where(
        and(
          eq(attachmentOriginals.originalPath, originalPath),
          ne(attachmentOriginals.state, "decoding"),
        ),
      );
    return row === undefined ? null : finishedOriginal(row);
  }

  async abandonAttachmentDecode(
    tx: Transaction,
    originalPath: string,
  ): Promise<{ kind: "abandoned" } | { kind: "stale" }> {
    const deleted = await tx
      .delete(attachmentOriginals)
      .where(
        and(
          eq(attachmentOriginals.originalPath, originalPath),
          eq(attachmentOriginals.state, "decoding"),
        ),
      )
      .returning({ id: attachmentOriginals.id });
    return deleted.length > 0 ? { kind: "abandoned" } : { kind: "stale" };
  }

  async rejectAttachmentOriginals(
    tx: Transaction,
    originalPaths: ReadonlyArray<string>,
    rejection: AttachmentRejection,
  ): Promise<number> {
    // One row per path: an upsert can't touch the same row twice.
    const paths = R.unique(originalPaths);
    if (paths.length === 0) return 0;
    const rejected = await tx
      .insert(attachmentOriginals)
      .values(
        paths.map((originalPath) => ({
          originalPath,
          state: "rejected" as const,
          result: null,
          decodeAttempts: 0,
          rejection,
        })),
      )
      .onConflictDoUpdate({
        target: attachmentOriginals.originalPath,
        set: { state: "rejected", result: null, rejection },
        setWhere: eq(attachmentOriginals.state, "ready"),
      })
      .returning({ id: attachmentOriginals.id });
    return rejected.length;
  }

  async listRejectedAttachmentOriginals(
    tx: Transaction,
    originalPaths: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<string>> {
    if (originalPaths.length === 0) return [];
    const rows = await tx
      .select({ originalPath: attachmentOriginals.originalPath })
      .from(attachmentOriginals)
      .where(
        and(
          inArray(attachmentOriginals.originalPath, [...originalPaths]),
          eq(attachmentOriginals.state, "rejected"),
        ),
      );
    return rows.map((row) => row.originalPath);
  }
}
