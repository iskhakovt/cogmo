import { match } from "ts-pattern";
import type { JsonValue } from "type-fest";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import {
  type AdapterDeps,
  type AdapterModule,
  type AdapterSetupResult,
  isRenderedMessage,
  type RenderedMessage,
} from "../adapter-module.js";
import { isClientAddress } from "../direct/client-address.js";
import type { DirectTextReply } from "../direct/write-direct-reply.js";
import type { DirectReplyAppend } from "../store/index.js";
import type { DirectReplyKind } from "../store/schema.js";
import type { Transport } from "../transport.js";
import type { DeliveryContext } from "../types.js";

export const channelType = "direct";

/**
 * Direct channel adapter — no long-running process.
 *
 * Inbound: the HTTP ingress (`web/direct.ts`), for a registered client's
 * addresses. Outbound: a delivery to a client's session writes an entry to
 * the client's reply feed (design/transport/direct-ingress.md → Replies), a
 * `reply` or `voice` keyed by the delivery's message and a `notice` without
 * one, as a scheduled skill's result is. A session with no client prefix has no
 * reader, so its deliveries are dropped with a debug line.
 */
export async function setup(deps: AdapterDeps): Promise<AdapterSetupResult> {
  const { transport } = deps;

  return {
    adapter: {
      deliver: async (platformAddress, content, context) => {
        if (!isClientAddress(platformAddress)) {
          logUnread("text");
          return;
        }
        await writeReply(transport, platformAddress, content, context);
      },
      sendVoice: async (platformAddress, audio, context) => {
        if (!isClientAddress(platformAddress)) {
          logUnread("voice");
          return;
        }
        // A clip is always a reply's part; the router passes its message.
        if (context === undefined) throw new Error("direct: a voice delivery with no message");
        const written = await transport.directReplies.writeVoice(platformAddress, {
          messageId: context.messageId,
          audio: audio.audio,
          mediaType: audio.mediaType,
        });
        logUnwritten(written, "voice");
      },
      act: async (action) => {
        if (action.kind !== "post_skill_result") return { kind: "unsupported" };
        const { kind, platformAddress, text } = action;
        if (!isClientAddress(platformAddress)) {
          logUnread("text");
          return { kind: "unsupported" };
        }
        const written = await transport.directReplies
          .write(platformAddress, { kind: "notice", text })
          .catch((err: unknown) => {
            logger.warn(
              { err: loggableError(err), skillRunMessageId: action.messageId },
              "direct: failed to write a scheduled skill's result",
            );
            return null;
          });
        if (written === null) return { kind: "performed", action: kind, outcome: "post_failed" };
        logUnwritten(written, "notice");
        const outcome = match(written)
          .with({ kind: "appended" }, { kind: "exists" }, () => "posted" as const)
          .with({ kind: "revoked" }, { kind: "no_client" }, () => "post_failed" as const)
          .exhaustive();
        return { kind: "performed", action: kind, outcome };
      },
      stop: async () => {},
      // No receive loop: inbound arrives over HTTP.
      liveness: () => null,
    },
  };
}

/** A delivery to a session no client can read is done; it leaves a debug line. */
function logUnread(part: "text" | "voice"): void {
  logger.debug({ part }, "direct: no client reads this session; delivery dropped");
}

/**
 * Write the delivery to its client's feed: a `reply` under the delivery's
 * message, naming its generated images by key, or a `notice` with none. The
 * feed has no documents; a reply's are not sent.
 */
async function writeReply(
  transport: Transport,
  platformAddress: string,
  content: RenderedMessage | JsonValue,
  context: DeliveryContext | undefined,
): Promise<void> {
  const rendered = isRenderedMessage(content);
  const text = rendered
    ? content.text
    : typeof content === "string"
      ? content
      : JSON.stringify(content);
  const images = rendered
    ? (content.images ?? []).map(({ path, mediaType }) => ({ key: path, mediaType }))
    : [];
  const reply: DirectTextReply =
    context === undefined
      ? { kind: "notice", text }
      : { kind: "reply", messageId: context.messageId, text, images };
  logUnwritten(await transport.directReplies.write(platformAddress, reply), reply.kind);
}

/** A delivery the feed refused or already held is done; it leaves a log line, not an error. */
function logUnwritten(written: DirectReplyAppend, kind: DirectReplyKind): void {
  match(written)
    .with({ kind: "appended" }, () => undefined)
    .with({ kind: "exists" }, () => logger.info({ kind }, "direct: feed entry already written"))
    .with({ kind: "revoked" }, { kind: "no_client" }, ({ kind: refusal }) =>
      logger.warn({ kind, refusal }, "direct: no feed entry for a client that is not active"),
    )
    .exhaustive();
}

export default {
  channelType,
  setup,
  // An address outside a client's has no feed.
  isSomeoneThere: isClientAddress,
} satisfies AdapterModule;
