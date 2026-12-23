import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";
import { InboundContentSchema } from "../../agent/conversation/inbound-content.js";
import { conversations, messages, profiles, turns, users } from "../../agent/store/schema.js";
import { jsonbZod, pk, ts } from "../../db/helpers.js";
import { NormalizedImageResultSchema } from "../attachment-original.js";

/**
 * `channel_sessions.status` records reachability — whether we can deliver
 * to the user on this channel right now. See design/transport/sessions.md.
 */
export const channelSessionStatus = pgEnum("channel_session_status", ["active", "closed"]);
export type ChannelSessionStatus = (typeof channelSessionStatus.enumValues)[number];

/**
 * Predicate of `uq_sessions_active_address`, spelled as Postgres stores it. An
 * `ON CONFLICT` inferring that partial index repeats it as `targetWhere`.
 */
export const ACTIVE_SESSION = sql`status = 'active'::channel_session_status`;

/**
 * `channel_sessions.receive` — which responses this session gets.
 * `routed` is the turn's reply or broadcast routing; `all` is Web-UI-style
 * "watch everything" (private only); `none` is input-only (muted).
 */
export const channelSessionReceive = pgEnum("channel_session_receive", ["none", "routed", "all"]);
export type ChannelSessionReceive = (typeof channelSessionReceive.enumValues)[number];

/**
 * `inbound_messages.source` — `user` for platform-delivered messages
 * (originating session FK populated), `scheduled` for a task's fire and
 * `pipeline` for a stage's prompt, synthetic inbounds with no originating
 * session. A check constraint enforces the link.
 */
export const inboundMessageSource = pgEnum("inbound_message_source", [
  "user",
  "scheduled",
  "pipeline",
]);
export type InboundMessageSource = (typeof inboundMessageSource.enumValues)[number];

/**
 * `inbound_messages.batch_status` — a chat inbound's place in turn batching
 * (design/turn-batching.md → States): `pending` until a turn claims it,
 * `claimed` while that turn is open, `answered` once it completes. A failed
 * turn returns its rows to `pending`. `exempt` is a pipeline stage's prompt,
 * which no chat turn batches; `legacy` a row the backfill found answered by
 * cursor, with no turn on record.
 */
export const inboundBatchStatus = pgEnum("inbound_batch_status", [
  "pending",
  "claimed",
  "answered",
  "legacy",
  "exempt",
]);
export type InboundBatchStatus = (typeof inboundBatchStatus.enumValues)[number];

/**
 * `attachment_originals.state` — `decoding` is committed before an image's
 * decode, `ready` carries its result, `rejected` marks an original a provider
 * refused. See design/transport/attachments.md → Original records.
 */
export const attachmentOriginalState = pgEnum("attachment_original_state", [
  "decoding",
  "ready",
  "rejected",
]);
export type AttachmentOriginalState = (typeof attachmentOriginalState.enumValues)[number];

/**
 * `attachment_originals.rejection` — why a provider refused a request carrying
 * the original: `bad_request` for a 400, `too_large` for a 413.
 */
export const attachmentRejection = pgEnum("attachment_rejection", ["bad_request", "too_large"]);
export type AttachmentRejection = (typeof attachmentRejection.enumValues)[number];

/**
 * `channels.identity_mode` — how a platform handle resolves to a user. See
 * design/transport/identity.md.
 */
export const channelIdentityMode = pgEnum("channel_identity_mode", ["fixed", "mapped", "create"]);
export type ChannelIdentityMode = (typeof channelIdentityMode.enumValues)[number];

/**
 * Predicate of `uq_channels_fixed_type`, spelled as Postgres stores it. An
 * `ON CONFLICT` inferring that partial index repeats it as `targetWhere`.
 */
export const FIXED_IDENTITY_CHANNEL = sql`identity_mode = 'fixed'::channel_identity_mode`;

export const channels = pgTable(
  "channels",
  {
    id: pk(),
    type: text("type").notNull(), // 'telegram' | 'direct' | 'slack' | 'web'
    // OPAQUE — encrypted ciphertext or plaintext credentials handed back to the
    // adapter SDK unchanged (Telegram bot token, OAuth bundle, etc.). Cogmo
    // never inspects the contents, so it stays raw `jsonb` rather than being
    // gated by a Zod schema (the JSONB rule in `.agents/rules/architecture-rules.md`
    // exempts opaque payloads).
    credentials: jsonb("credentials").notNull(),
    identityMode: channelIdentityMode("identity_mode").notNull(),
    /**
     * Per-channel cap on TTS reply length. Above the cap, the orchestrator
     * skips TTS and sends a "(too long for voice)" follow-up note instead;
     * the streamed text reply is unaffected. Default 700 chars ≈ 60s of
     * speech at conversational pace. See design/voice.md.
     */
    voiceMaxReplyChars: integer("voice_max_reply_chars").notNull().default(700),
    createdAt: ts(),
  },
  (t) => [
    // One fixed-identity channel per type; key of `insertOrRecoverFixedChannel`.
    uniqueIndex("uq_channels_fixed_type").on(t.type).where(FIXED_IDENTITY_CHANNEL),
  ],
);

export const channelSessions = pgTable(
  "channel_sessions",
  {
    id: pk(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id),
    platformAddress: text("platform_address").notNull(), // opaque, channel-specific
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id),
    status: channelSessionStatus("status").notNull(),
    receive: channelSessionReceive("receive").notNull(),
    // The session whose owed replies this one's chat still takes: the first of
    // an unbroken run of system moves. Null when the user, or an idle reset,
    // opened the session: it continues none. See design/transport/sessions.md →
    // Replies follow a move.
    continuesSessionId: uuid("continues_session_id").references(
      (): AnyPgColumn => channelSessions.id,
    ),
    // Nothing reads or writes it; see design/transport/sessions.md → Lifecycle.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: ts(),
  },
  (t) => [
    // One active session per address; key of the keyed insert behind
    // `swapSession`. See design/transport/sessions.md → Lifecycle.
    uniqueIndex("uq_sessions_active_address")
      .on(t.channelId, t.platformAddress)
      .where(ACTIVE_SESSION),
    index("idx_sessions_channel_address").on(t.channelId, t.platformAddress, t.id),
    index("idx_sessions_receive_all")
      .on(t.conversationId)
      .where(sql`status = 'active' AND receive = 'all'`),
  ],
);

export const inboundMessages = pgTable(
  "inbound_messages",
  {
    id: pk(),
    // Nullable: `source='scheduled'` and `source='pipeline'` rows have no
    // originating session.
    // The check constraint below ties nullability to `source`.
    channelSessionId: uuid("channel_session_id").references(() => channelSessions.id),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id), // denormalized for query performance
    content: jsonbZod("content", InboundContentSchema).notNull(),
    platformTs: timestamp("platform_ts", { withTimezone: true }).notNull(), // when the user sent it
    source: inboundMessageSource("source").notNull(),
    /**
     * Idempotency key every system-originated inbound carries, and a `user`
     * row may (the check constraint enforces the link). Scheduled fires use
     * `${taskId}:${scheduledFor}` — the id of the ticker's fire
     * event, pre-checked on every dispatch so a retry that lands
     * after the commit reuses the row instead of rotating again. Pipeline
     * stages use `pipeline:${runId}:${stageId}:${iteration}`; a Direct
     * client's message `direct:${clientId}:${Idempotency-Key}`
     * (design/transport/direct-ingress.md → Inbound).
     */
    idempotencyKey: text("idempotency_key"),
    batchStatus: inboundBatchStatus("batch_status").notNull(),
    // The turn that claimed or answered the row; set exactly in those states
    // (chk_inbound_turn).
    turnId: uuid("turn_id").references(() => turns.id),
    createdAt: ts(),
  },
  (t) => [
    uniqueIndex("uq_inbound_idempotency_key")
      .on(t.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    // A user inbound arrives on a session and may carry a key (a Direct
    // client's); every system-originated source (`scheduled`, `pipeline`, and
    // any added later) has no session and carries its idempotency key.
    check(
      "chk_inbound_source_session",
      sql`(${t.source} = 'user' AND ${t.channelSessionId} IS NOT NULL)
        OR (${t.source} <> 'user' AND ${t.channelSessionId} IS NULL AND ${t.idempotencyKey} IS NOT NULL)`,
    ),
    // Admission's read: a conversation's pending chat rows in id order.
    index("idx_inbound_pending").on(t.conversationId, t.id).where(sql`batch_status = 'pending'`),
    check(
      "chk_inbound_batch_exempt",
      sql`(${t.source} = 'pipeline') = (${t.batchStatus} = 'exempt')`,
    ),
    check(
      "chk_inbound_turn",
      sql`(${t.batchStatus} IN ('claimed', 'answered')) = (${t.turnId} IS NOT NULL)`,
    ),
  ],
);

/**
 * Per-chat default profile. Keyed on `(channel_id, platform_address)` —
 * one row per Telegram chat / Direct address / etc. When set, new
 * conversations on that chat use this profile unless the caller passed an
 * explicit `profileId`. Falls back to the global `defaultProfileId` baked
 * into the Transport when no row exists.
 *
 * Set via `/profile default <name>` and cleared via `/profile default clear`
 * in the Telegram adapter; the row is upserted on set and deleted on clear.
 *
 * Both FKs are `ON DELETE CASCADE`: deleting a channel sweeps its defaults
 * with it, and deleting a profile silently unpins any chats using it as
 * default (the binding is ephemeral preference, not historical data — the
 * affected chats fall back to the global default on the next `createConv`).
 */
export const chatDefaultProfiles = pgTable(
  "chat_default_profiles",
  {
    id: pk(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    platformAddress: text("platform_address").notNull(),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    createdAt: ts(),
  },
  (t) => [unique("uq_chat_default_profiles").on(t.channelId, t.platformAddress)],
);

/**
 * One buffered inbound held during a boundary prompt — message content + the
 * platform timestamp at which the user sent it. Multiple entries accumulate
 * when the user keeps typing while the prompt is unanswered.
 *
 * No `channel_session_id` is stored: at hold creation the prior session is
 * already closed and a new session won't exist until resolution. The session
 * is assigned when the buffered rows are drained into `inbound_messages`.
 *
 * `platformTs` is serialised as an ISO 8601 string (JSON doesn't have a Date
 * type), then converted back at drain time.
 */
export const BufferedInboundEntrySchema = z.object({
  content: InboundContentSchema,
  platformTs: z.string().datetime(),
});
export type BufferedInboundEntry = z.infer<typeof BufferedInboundEntrySchema>;

export const BufferedInboundsSchema = z.array(BufferedInboundEntrySchema);

/**
 * `boundary_pending` is the holding area for an inbound that arrived after
 * `resolveSession` decided to rotate due to idle and the prior conversation
 * was substantial enough to be worth asking about. The bot has sent a prompt
 * with "Resume / Start fresh" buttons; nothing is persisted to
 * `inbound_messages` until the user picks (or the waiter times out).
 *
 * Holding logic:
 *   - One row per (channel_id, platform_address) — UNIQUE enforces it.
 *   - Subsequent inbounds during the hold append to `buffered_inbounds`;
 *     they don't create a second prompt.
 *   - On resolution (button tap / `/new` / `/resume` / waiter timeout), the
 *     resolver drains the buffer into `inbound_messages` bound to the chosen
 *     conversation, emits `inbound/arrived` per row, and deletes this row.
 */
export const boundaryPending = pgTable(
  "boundary_pending",
  {
    id: pk(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    platformAddress: text("platform_address").notNull(),
    /**
     * Platform-side user handle (e.g. Telegram user id) captured at prompt
     * time. Stored so the waiter-timeout path — which has no Telegram
     * context — can call `createConversation`/`resumeConversation` with the
     * same identity that would have been checked on a button tap.
     */
    platformUserHandle: text("platform_user_handle").notNull(),
    priorConversationId: uuid("prior_conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /**
     * Channel-side id of the prompt message. Used first to attach the
     * inline keyboard after the row exists, then carried onto
     * `boundary/resolved` so the adapter can edit the prompt to its outcome
     * and strip the keyboard once the hold resolves (including the timeout
     * path, where no channel callback runs).
     */
    promptMessageId: text("prompt_message_id").notNull(),
    bufferedInbounds: jsonbZod("buffered_inbounds", BufferedInboundsSchema).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: ts(),
  },
  (t) => [unique("uq_boundary_pending_address").on(t.channelId, t.platformAddress)],
);

export const userIdentities = pgTable(
  "user_identities",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id),
    platformHandle: text("platform_handle"), // NULL for wildcard entries
    isWildcard: boolean("is_wildcard").notNull(), // true ⟺ platform_handle IS NULL
    autoCreated: boolean("auto_created").notNull(),
    createdAt: ts(),
  },
  (t) => [
    unique("uq_identities_channel_handle").on(t.channelId, t.platformHandle).nullsNotDistinct(),
    check("chk_wildcard_handle", sql`is_wildcard = (platform_handle IS NULL)`),
  ],
);

/**
 * One record per attachment original that arrival decoded or a provider
 * rejected, keyed by the original's AttachmentStore path. Arrival and the
 * transcript load read it, so a re-batched original reuses its result. Written
 * through keyed upserts; see design/transport/attachments.md → Original records.
 */
export const attachmentOriginals = pgTable(
  "attachment_originals",
  {
    id: pk(),
    originalPath: text("original_path").notNull().unique("uq_attachment_originals_path"),
    state: attachmentOriginalState("state").notNull(),
    // NULL while decoding and once rejected.
    result: jsonbZod("result", NormalizedImageResultSchema),
    // Claims that found no finished record: 1 when a decode inserts it, +1
    // each time an attempt meets the record a crashed attempt left.
    decodeAttempts: integer("decode_attempts").notNull(),
    // Set exactly when rejected.
    rejection: attachmentRejection("rejection"),
    createdAt: ts(),
  },
  (t) => [
    check(
      "chk_attachment_originals_decoding_result",
      sql`${t.state} <> 'decoding' OR ${t.result} IS NULL`,
    ),
    check(
      "chk_attachment_originals_ready_result",
      sql`${t.state} <> 'ready' OR ${t.result} IS NOT NULL`,
    ),
    check(
      "chk_attachment_originals_rejected_result",
      sql`${t.state} <> 'rejected' OR ${t.result} IS NULL`,
    ),
    check(
      "chk_attachment_originals_rejection",
      sql`(${t.state} = 'rejected') = (${t.rejection} IS NOT NULL)`,
    ),
  ],
);

/** `reply_deliveries.part`: the reply's text (with the turn's media), or its synthesized voice. */
export const replyDeliveryPart = pgEnum("reply_delivery_part", ["text", "voice"]);
export type ReplyDeliveryPart = (typeof replyDeliveryPart.enumValues)[number];

/**
 * `reply_deliveries.status`. See design/turn-workflow.md → `reply_deliveries`:
 * `owed` until a send settles it; `streamed` when the session's stream carried
 * the text; `skipped` and `failed` with their reason.
 */
export const replyDeliveryStatus = pgEnum("reply_delivery_status", [
  "owed",
  "streamed",
  "delivered",
  "skipped",
  "failed",
]);
export type ReplyDeliveryStatus = (typeof replyDeliveryStatus.enumValues)[number];

/**
 * `reply_deliveries.reason`, set exactly in `skipped` and `failed`. `skipped`
 * has `refused` (no session, adapter or capability, a session that is not
 * active, no TTS provider, a reply over the voice cap) or `no_text` (nothing
 * to send); `failed` has `out_of_attempts`.
 */
export const replyDeliveryReason = pgEnum("reply_delivery_reason", [
  "refused",
  "no_text",
  "out_of_attempts",
]);
export type ReplyDeliveryReason = (typeof replyDeliveryReason.enumValues)[number];

/**
 * One row per reply, session and part: the obligation to deliver, recorded in
 * the transaction that persists the reply. Ids, a part and a status only; the
 * reply's text stays in `messages`. See design/turn-workflow.md →
 * `reply_deliveries`.
 */
export const replyDeliveries = pgTable(
  "reply_deliveries",
  {
    id: pk(),
    replyMessageId: uuid("reply_message_id")
      .notNull()
      .references(() => messages.id),
    // The workflow that owes the delivery.
    ownerWorkflowId: text("owner_workflow_id").notNull(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => channelSessions.id, { onDelete: "cascade" }),
    part: replyDeliveryPart("part").notNull(),
    status: replyDeliveryStatus("status").notNull(),
    reason: replyDeliveryReason("reason"),
    createdAt: ts(),
  },
  (t) => [
    unique("uq_reply_deliveries_reply_session_part").on(t.replyMessageId, t.sessionId, t.part),
    index("reply_deliveries_owed_idx").on(t.createdAt).where(sql`status = 'owed'`),
    check(
      "chk_reply_deliveries_reason",
      sql`(${t.status} IN ('owed', 'streamed', 'delivered') AND ${t.reason} IS NULL) OR (${t.status} = 'skipped' AND ${t.reason} IS NOT NULL AND ${t.reason} IN ('refused', 'no_text')) OR (${t.status} = 'failed' AND ${t.reason} IS NOT DISTINCT FROM 'out_of_attempts')`,
    ),
  ],
);

/** `direct_clients.status`. See design/transport/direct-ingress.md → Clients. */
export const directClientStatus = pgEnum("direct_client_status", ["active", "revoked"]);
export type DirectClientStatus = (typeof directClientStatus.enumValues)[number];

/**
 * Predicate of `uq_direct_clients_active_name`, spelled as Postgres stores it.
 * An `ON CONFLICT` inferring that partial index repeats it as its target `where`.
 */
export const ACTIVE_DIRECT_CLIENT = sql`status = 'active'::direct_client_status`;

/**
 * The Direct channel's registered clients: each sends turns and reads replies
 * under its own bearer token, whose SHA-256 is all that is stored. A revoked
 * row stays, and its name can be added again as a new client. See
 * design/transport/direct-ingress.md → Clients.
 */
export const directClients = pgTable(
  "direct_clients",
  {
    id: pk(),
    name: text("name").notNull(),
    status: directClientStatus("status").notNull(),
    // SHA-256 hex of the raw 32-byte bearer token.
    tokenHash: text("token_hash").notNull().unique(),
    // Null exactly while the client is active (chk_direct_clients_revoked_at).
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: ts(),
  },
  (t) => [
    // One active client per name; the conflict target of `insert`.
    uniqueIndex("uq_direct_clients_active_name").on(t.name).where(ACTIVE_DIRECT_CLIENT),
    check(
      "chk_direct_clients_revoked_at",
      sql`(${t.status} = 'revoked') = (${t.revokedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * Each Direct client's reply-feed counter: the position its next entry takes.
 * A row of its own, so a delivery locking it never locks the client row an
 * accept locks. See design/transport/direct-ingress.md → Replies.
 */
export const directReplyCursors = pgTable("direct_reply_cursors", {
  id: pk(),
  clientId: uuid("client_id")
    .notNull()
    .unique()
    .references(() => directClients.id),
  nextPosition: bigint("next_position", { mode: "number" }).notNull(),
  createdAt: ts(),
});

/** `direct_replies.kind`. See design/transport/direct-ingress.md → Replies. */
export const directReplyKind = pgEnum("direct_reply_kind", ["reply", "voice", "notice"]);
export type DirectReplyKind = (typeof directReplyKind.enumValues)[number];

/** An object a feed entry names: its storage key and the media type its bytes carry. */
const DirectReplyObjectSchema = z.strictObject({
  key: z.string().min(1),
  mediaType: z.string().min(1),
});

/** `direct_replies.images`: a `reply`'s generated images, under the keys the transcript owns. */
export const DirectReplyImagesSchema = z.array(DirectReplyObjectSchema);

/** `direct_replies.voice`: a `voice` entry's clip, under `direct-voice/<messageId>`. */
export const DirectReplyVoiceSchema = DirectReplyObjectSchema;

/**
 * One entry of a Direct client's reply feed, at a position gapless per
 * client. Immutable: inserted by a delivery, deleted by `direct-reply-sweep`
 * at retention. See design/transport/direct-ingress.md → Replies.
 */
export const directReplies = pgTable(
  "direct_replies",
  {
    id: pk(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => directClients.id),
    position: bigint("position", { mode: "number" }).notNull(),
    // The session's `<clientId>/<address>`.
    platformAddress: text("platform_address").notNull(),
    kind: directReplyKind("kind").notNull(),
    // Null exactly for a `notice` (chk_direct_replies_message).
    messageId: uuid("message_id").references(() => messages.id),
    text: text("text").notNull(),
    images: jsonbZod("images", DirectReplyImagesSchema).notNull(),
    // Set exactly for a `voice` entry (chk_direct_replies_voice).
    voice: jsonbZod("voice", DirectReplyVoiceSchema),
    createdAt: ts(),
  },
  (t) => [
    unique("uq_direct_replies_client_position").on(t.clientId, t.position),
    // A reply or voice entry lands once per message and address: two of a
    // client's addresses can share a conversation. A notice's null id never conflicts.
    unique("uq_direct_replies_client_address_message_kind").on(
      t.clientId,
      t.platformAddress,
      t.messageId,
      t.kind,
    ),
    // The sweep's cutoff.
    index("direct_replies_created_at_idx").on(t.createdAt),
    check("chk_direct_replies_message", sql`(${t.kind} = 'notice') = (${t.messageId} IS NULL)`),
    check("chk_direct_replies_voice", sql`(${t.kind} = 'voice') = (${t.voice} IS NOT NULL)`),
    check("chk_direct_replies_voice_text", sql`${t.kind} <> 'voice' OR ${t.text} = ''`),
    check(
      "chk_direct_replies_images",
      sql`${t.kind} = 'reply' OR jsonb_array_length(${t.images}) = 0`,
    ),
  ],
);
