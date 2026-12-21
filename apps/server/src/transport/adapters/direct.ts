import { match } from "ts-pattern";
import type { JsonValue } from "type-fest";
import type { z } from "zod";
import { type Durable, runFromStepTools } from "../../inngest/durable.js";
import { directInbound, directOutbound } from "../../inngest/events.js";
import { logger } from "../../logger.js";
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
import type { Transport, TransportError } from "../transport.js";
import type { DeliveryContext } from "../types.js";

export const channelType = "direct";

type DirectInboundData = z.infer<typeof directInbound.schema>;

export type DirectInboundResult =
  | { status: "new_conversation" }
  | { status: "emitted"; conversationId: string }
  /** Transport refused the message: an unknown sender, or a session gone before emit. */
  | { status: "rejected"; reason: TransportError }
  /** The address is a registered client's, which only the HTTP ingress reaches. */
  | { status: "client_address" };

/**
 * Inbound body for the Direct channel — extracted from the Inngest function
 * so it's unit-testable by direct call with `makeStepRun()`, no real client
 * required. `/new` closes the session; anything else resolves (or creates)
 * the session and emits the message. Each transport touch is its own
 * `step.run` so an Inngest retry replays from the durable cache.
 *
 * Transport's refusals are deterministic, so the run completes as `rejected`
 * rather than throwing into a retry that meets the same answer. Steps return
 * them as plain records: a neverthrow `Result` does not survive the step's
 * JSON round trip.
 */
export async function handleDirectInbound(
  deps: { transport: Transport },
  event: DirectInboundData,
  stepRun: Durable["run"],
): Promise<DirectInboundResult> {
  const { transport } = deps;
  const { platformAddress, text, platformTs } = event;

  if (isClientAddress(platformAddress)) {
    logger.warn({ platformAddress }, "direct: refused an event for a client's address");
    return { status: "client_address" };
  }

  if (text === "/new") {
    await stepRun("close-session", async () => {
      // One statement on the address: no lookup for a concurrent swap to stale.
      match(await transport.closeActiveSession(platformAddress))
        .with({ kind: "closed" }, ({ sessionId }) =>
          logger.info({ platformAddress, sessionId }, "direct: session closed"),
        )
        .with({ kind: "none" }, () =>
          logger.info({ platformAddress }, "direct: no active session to close"),
        )
        .exhaustive();
    });
    return { status: "new_conversation" };
  }

  const resolved = await stepRun("resolve-or-create-session", async () => {
    const existing = await transport.resolveSession(platformAddress);
    if (existing) return { ok: true as const, session: existing };
    const created = await transport.createConversation(platformAddress, platformAddress, {
      isPrivate: true,
    });
    return created.match(
      (session) => ({ ok: true as const, session }),
      (reason) => ({ ok: false as const, reason }),
    );
  });
  if (!resolved.ok) return rejected(platformAddress, resolved.reason);
  const { session } = resolved;

  const emitted = await stepRun("emit-inbound", async () => {
    const first = await transport.emit(session.id, text, new Date(platformTs));
    if (first.isOk()) return { ok: true as const, conversationId: session.conversationId };
    return match(first.error)
      .with({ code: "session_closed" }, async (reason) => {
        // The session closed between the resolve step and this one — a
        // rotation or `/new` landed. The message belongs to whatever is active
        // on the address now; one more lookup finds it.
        const current = await transport.resolveSession(platformAddress);
        if (!current) return { ok: false as const, reason };
        const retry = await transport.emit(current.id, text, new Date(platformTs));
        return retry.match(
          () => ({ ok: true as const, conversationId: current.conversationId }),
          (again) => ({ ok: false as const, reason: again }),
        );
      })
      .otherwise((reason) => ({ ok: false as const, reason }));
  });
  if (!emitted.ok) return rejected(platformAddress, emitted.reason);

  return { status: "emitted", conversationId: emitted.conversationId };
}

function rejected(platformAddress: string, reason: TransportError): DirectInboundResult {
  logger.warn({ platformAddress, reason }, "direct: transport rejected the inbound message");
  return { status: "rejected", reason };
}

/**
 * Direct channel adapter — no long-running process.
 *
 * Inbound: the HTTP ingress (`web/direct.ts`) for a registered client's
 * addresses; the `adapter/direct/inbound` Inngest function for any other.
 * Outbound: a delivery to a client's session writes an entry to the client's
 * reply feed (design/transport/direct-ingress.md → Replies), a `reply` or
 * `voice` keyed by the delivery's message and a `notice` without one; a
 * delivery to any other session emits `adapter/direct/outbound`.
 */
export async function setup(deps: AdapterDeps): Promise<AdapterSetupResult> {
  const { transport, inngest } = deps;

  const inboundFn = inngest.createFunction(
    { id: "direct-inbound", triggers: [directInbound] },
    async ({ event, step }) =>
      handleDirectInbound({ transport }, event.data, runFromStepTools(step)),
  );

  return {
    adapter: {
      deliver: async (platformAddress, content, context) => {
        if (isClientAddress(platformAddress)) {
          await writeReply(transport, platformAddress, content, context);
          return;
        }
        if (isRenderedMessage(content)) {
          const images = content.images?.map((img) => ({
            data: img.data.toString("base64"),
            mediaType: img.mediaType,
          }));
          await inngest.send(
            directOutbound.create({
              platformAddress,
              content: content.text,
              ...(images && images.length > 0 && { images }),
            }),
          );
        } else {
          const text = typeof content === "string" ? content : JSON.stringify(content);
          await inngest.send(
            directOutbound.create({
              platformAddress,
              content: text,
            }),
          );
        }
      },
      // Voice rides on its own `directOutbound` event with `content: ""`, so a
      // console client correlates it to the text by `platformAddress`.
      sendVoice: async (platformAddress, audio, context) => {
        if (isClientAddress(platformAddress)) {
          // A clip is always a reply's part; the router passes its message.
          if (context === undefined) throw new Error("direct: a voice delivery with no message");
          const written = await transport.directReplies.writeVoice(platformAddress, {
            messageId: context.messageId,
            audio: audio.audio,
            mediaType: audio.mediaType,
          });
          logUnwritten(written, "voice");
          return;
        }
        await inngest.send(
          directOutbound.create({
            platformAddress,
            content: "",
            voice: {
              data: audio.audio.toString("base64"),
              mediaType: audio.mediaType,
            },
          }),
        );
      },
      stop: async () => {},
      // No receive loop: inbound arrives over HTTP or on an Inngest function.
      liveness: () => null,
    },
    functions: [inboundFn],
  };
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

export default { channelType, setup } satisfies AdapterModule;
