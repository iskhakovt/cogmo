import { z } from "zod";

/**
 * What `GET /api/direct/messages/{inboundMessageId}` answers for an accepted
 * message, read from its inbound row and the turns that held it
 * (design/transport/direct-ingress.md → Status):
 *
 * - `pending`: no turn holds it: none has taken it yet, or the newest that
 *   took it stopped for a newer message before starting on it.
 * - `running`: a turn holds it.
 * - `answered`: its turn completed with the reply `messageId`, whose prose is
 *   `text` (empty for a reply of images only).
 * - `interrupted`: a newer message stopped its turn; the reply to both comes
 *   on the feed as the newer message's.
 * - `failed`: the newest turn that held it failed. Not terminal: the first
 *   wake that authorises the row while no cooldown is open retries it.
 */
export const DirectStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }),
  z.object({ state: z.literal("running") }),
  z.object({ state: z.literal("answered"), messageId: z.string(), text: z.string() }),
  z.object({ state: z.literal("interrupted") }),
  z.object({
    state: z.literal("failed"),
    failureKind: z.enum([
      "internal",
      "abandoned",
      "rows_deleted",
      "bad_request",
      "auth",
      "billing",
      "provider_unavailable",
      "timed_out",
      "cancelled",
      "terminated",
      "operator",
    ]),
  }),
]);
export type DirectStatus = z.infer<typeof DirectStatusSchema>;

/** An object's bytes inlined: base64 `data` and its media type. */
const DirectMediaSchema = z.object({ data: z.base64(), mediaType: z.string() });

/** The client's name for the conversation, as the accept took it. */
const DirectAddressSchema = z.string().min(1).max(200);

/**
 * One entry of a client's reply feed (design/transport/direct-ingress.md →
 * Replies), at its `position` and on the client's own `address`:
 *
 * - `reply`: the reply `messageId`, its `text` and its generated `images`.
 * - `voice`: the reply's clip.
 * - `notice`: text with no message behind it, such as a failure notice.
 *
 * A `reply` or `voice` entry is identified by `address`, `messageId` and
 * `kind` together: two of a client's addresses can share a conversation, and
 * each gets its own entry of one message, so a client that dedups on
 * `messageId` alone drops the second. The status route's `messageId` matches
 * within one address.
 *
 * `expired` is true when an object the entry names can never be read; its
 * bytes are then absent (`images` empty, `voice` null) and the text stays.
 */
export const DirectReplySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("reply"),
    position: z.number().int().positive(),
    address: DirectAddressSchema,
    messageId: z.uuid(),
    text: z.string(),
    images: z.array(DirectMediaSchema),
    expired: z.boolean(),
  }),
  z.object({
    kind: z.literal("voice"),
    position: z.number().int().positive(),
    address: DirectAddressSchema,
    messageId: z.uuid(),
    voice: DirectMediaSchema.nullable(),
    expired: z.boolean(),
  }),
  z.object({
    kind: z.literal("notice"),
    position: z.number().int().positive(),
    address: DirectAddressSchema,
    text: z.string(),
  }),
]);
export type DirectReply = z.infer<typeof DirectReplySchema>;

/**
 * What `GET /api/direct/replies` answers: the entries after the request's
 * `after`, in order, and the position to read on from: the last entry's, or
 * `after` itself for an empty page.
 */
export const DirectReplyPageSchema = z.object({
  position: z.number().int().nonnegative(),
  replies: z.array(DirectReplySchema),
});
export type DirectReplyPage = z.infer<typeof DirectReplyPageSchema>;
