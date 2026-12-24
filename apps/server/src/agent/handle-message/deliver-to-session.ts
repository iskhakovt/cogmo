import { err, ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { Message } from "../../llm/types.js";
import type { AttachmentStore } from "../../transport/attachment-store.js";
import type {
  DeliveryRouter,
  NothingToSend,
  SendRefusal,
  SessionOutbound,
  SessionRefused,
} from "../../transport/delivery-router.js";
import type {
  ReplyDeliveryRow,
  ReplyDeliverySettlement,
  TransportStore,
} from "../../transport/store/index.js";
import type { ReplyDeliveryStatus } from "../../transport/store/schema.js";
import { loggableError } from "../../util/loggable-error.js";
import type { VoiceBundle } from "../../voice/resolver.js";
import { extractGeneratedDocuments, extractGeneratedImages } from "../extract-images.js";
import type { SessionStream } from "./reply-deliveries.js";

export interface DeliverToSessionDeps {
  runInTx: Transactor;
  transportStore: Pick<
    TransportStore,
    "getReplyDelivery" | "settleReplyDelivery" | "getVoiceMaxReplyChars"
  >;
  attachments: Pick<AttachmentStore, "download">;
  deliveryRouter: Pick<DeliveryRouter, "sendToSession">;
}

export interface DeliverToSessionArgs {
  deliveryId: string;
  conversationId: string;
  /** The persisted reply's text, and the turn's messages its generated media come from. */
  reply: { text: string; newMessages: ReadonlyArray<Message> };
  /**
   * What the turn's stream left each session it reached (`finishStream`):
   * whether it covered the text, and the positions of the reply's media its
   * handle sent. A session absent from it is uncovered and was sent none.
   */
  streams: ReadonlyArray<SessionStream>;
  voiceBundle: VoiceBundle | undefined;
  turnLogger: Logger;
}

/**
 * `delivered` and `skipped`: this call settled the row. `settled`: the row
 * was already past `owed`, so nothing was sent. `gone`: no row, its session
 * deleted.
 */
export type DeliverToSessionOutcome =
  | { kind: "delivered" }
  | { kind: "skipped"; reason: "refused" | "no_text" }
  | { kind: "settled"; status: ReplyDeliveryStatus }
  | { kind: "gone" };

/** What a send settles the row to, and what the call returns once it has. */
interface Settlement {
  to: ReplyDeliverySettlement;
  outcome: DeliverToSessionOutcome;
}

/** The TTS cap a channel without its own uses. */
const DEFAULT_VOICE_MAX_REPLY_CHARS = 700;

const VOICE_OVER_CAP_NOTE = "(text reply too long for voice — see above)";

/**
 * Send one `owed` delivery row and settle it (design/turn-workflow.md →
 * `reply_deliveries`): `text` sends, through the session's batch `deliver`,
 * the reply's text unless the session's stream covered it, with the turn's
 * generated media at the positions its stream handle didn't report sent;
 * `voice` synthesizes the reply and sends the clip. A session that can't
 * take the part settles `skipped` (`refused`); text that renders to nothing with no medium
 * outstanding settles `skipped` (`no_text`). `nothing_to_send` (no text
 * renders and every outstanding download failed) leaves the row `owed`, as
 * does an adapter or TTS failure, which throws; the caller retries both. A
 * send that landed before a crash sends again.
 */
export async function deliverToSession(
  deps: DeliverToSessionDeps,
  args: DeliverToSessionArgs,
): Promise<Result<DeliverToSessionOutcome, NothingToSend>> {
  const row = await deps.runInTx((tx) => deps.transportStore.getReplyDelivery(tx, args.deliveryId));
  if (row === undefined) return ok({ kind: "gone" });
  return match(row)
    .returnType<Promise<Result<DeliverToSessionOutcome, NothingToSend>>>()
    .with({ status: "owed" }, async (owed) => {
      const settlement = (await send(deps, args, owed))
        .map((): Settlement => ({ to: { status: "delivered" }, outcome: { kind: "delivered" } }))
        .orElse((refusal) =>
          match(refusal)
            .returnType<Result<Settlement, NothingToSend>>()
            .with({ kind: "refused" }, () =>
              ok({
                to: { status: "skipped", reason: "refused" },
                outcome: { kind: "skipped", reason: "refused" },
              }),
            )
            .with({ kind: "no_text" }, () =>
              ok({
                to: { status: "skipped", reason: "no_text" },
                outcome: { kind: "skipped", reason: "no_text" },
              }),
            )
            .with({ kind: "nothing_to_send" }, (nothing) => err(nothing))
            .exhaustive(),
        );
      if (settlement.isErr()) return err(settlement.error);
      const { to, outcome } = settlement.value;
      const settled = await deps.runInTx((tx) =>
        deps.transportStore.settleReplyDelivery(tx, owed.id, to),
      );
      return ok(
        match(settled)
          .returnType<DeliverToSessionOutcome>()
          .with({ kind: "transitioned" }, () => outcome)
          .with({ kind: "stale" }, ({ status }) => {
            args.turnLogger.warn(
              { deliveryId: owed.id, status },
              "reply delivery settled meanwhile",
            );
            return { kind: "settled", status };
          })
          .with({ kind: "not_found" }, () => ({ kind: "gone" }))
          .exhaustive(),
      );
    })
    .with({ status: P.union("streamed", "delivered", "skipped", "failed") }, async ({ status }) =>
      ok({ kind: "settled", status }),
    )
    .exhaustive();
}

/** The part has nothing a send could ever carry: no medium outstanding, and no text that renders. */
interface NoText {
  kind: "no_text";
}

/**
 * Build the row's part and send it; `refused` when the session can't take
 * it. A text part that would reach the chat empty is `no_text` when no
 * medium is outstanding, else `nothing_to_send`: its downloads may succeed
 * on a retry.
 */
async function send(
  deps: DeliverToSessionDeps,
  args: DeliverToSessionArgs,
  row: ReplyDeliveryRow,
): Promise<Result<void, SendRefusal | NoText>> {
  return match(row.part)
    .returnType<Promise<Result<void, SendRefusal | NoText>>>()
    .with("text", async () => {
      const { outbound, outstanding } = await textOutbound(deps, args, row.sessionId);
      const sent = await deps.deliveryRouter.sendToSession(row.sessionId, outbound, {
        messageId: row.replyMessageId,
      });
      return sent.orElse((refusal) =>
        match(refusal)
          .returnType<Result<void, SendRefusal | NoText>>()
          .with({ kind: "refused" }, (refused) => err(refused))
          .with({ kind: "nothing_to_send" }, (nothing) =>
            err(outstanding > 0 ? nothing : { kind: "no_text" }),
          )
          .exhaustive(),
      );
    })
    .with("voice", async () => {
      const outbound = await voiceOutbound(deps, args, row.sessionId);
      return outbound.isErr()
        ? err(outbound.error)
        : deps.deliveryRouter.sendToSession(row.sessionId, outbound.value, {
            messageId: row.replyMessageId,
          });
    })
    .exhaustive();
}

/**
 * The text part, and how many generated media it owes (downloaded or not).
 * A medium's position is its index in the reply's images followed by its
 * documents, `replyMediaPaths`'s order, which `SessionStream.mediaSent` names.
 */
async function textOutbound(
  deps: DeliverToSessionDeps,
  { reply, streams, turnLogger }: DeliverToSessionArgs,
  sessionId: string,
): Promise<{ outbound: SessionOutbound; outstanding: number }> {
  const stream = streams.find((session) => session.sessionId === sessionId);
  const sent = new Set(stream?.mediaSent ?? []);
  const images = extractGeneratedImages(reply.newMessages);
  const imageRefs = images.filter((_, position) => !sent.has(position));
  const documentRefs = extractGeneratedDocuments(reply.newMessages).filter(
    (_, index) => !sent.has(images.length + index),
  );
  const downloadedImages = await downloadEach(
    deps.attachments,
    imageRefs,
    (ref, data) => ({ data, mediaType: ref.mediaType, path: ref.path }),
    "outbound image download failed, skipping",
    turnLogger,
  );
  const documents = await downloadEach(
    deps.attachments,
    documentRefs,
    (ref, data) => ({ data, mediaType: ref.mediaType, name: ref.name }),
    "outbound document download failed, skipping",
    turnLogger,
  );
  return {
    outbound: {
      kind: "text",
      // A covered session saw the text as it streamed; it is owed only media.
      content: stream?.textCovered === true ? "" : reply.text,
      ...(downloadedImages.length > 0 && { images: downloadedImages }),
      ...(documents.length > 0 && { documents }),
    },
    outstanding: imageRefs.length + documentRefs.length,
  };
}

/**
 * The reply as a voice clip, or `refused` when this session gets none: no TTS
 * provider, or a reply over the conversation's cap, which sends the session a
 * note instead. Voice is the bonus of Option B (design/voice.md): the text
 * reply reaches the session through its own row.
 */
async function voiceOutbound(
  deps: DeliverToSessionDeps,
  { conversationId, reply, voiceBundle, turnLogger }: DeliverToSessionArgs,
  sessionId: string,
): Promise<Result<SessionOutbound, SessionRefused>> {
  const tts = voiceBundle?.tts;
  if (tts === undefined) {
    turnLogger.warn("voice reply skipped — no TTS provider");
    return err({ kind: "refused" });
  }
  const cap =
    (await deps.runInTx((tx) =>
      deps.transportStore.getVoiceMaxReplyChars(tx, { conversationId, sessionId }),
    )) ?? DEFAULT_VOICE_MAX_REPLY_CHARS;
  if (reply.text.length > cap) {
    turnLogger.info({ length: reply.text.length, cap }, "voice reply skipped — over cap");
    // Best-effort: the note explains a missing clip, and the text reply stands.
    // Sent with no delivery context: it is a notice, not the reply.
    try {
      await deps.deliveryRouter.sendToSession(
        sessionId,
        { kind: "text", content: VOICE_OVER_CAP_NOTE },
        null,
      );
    } catch (notifyErr) {
      turnLogger.warn(
        { err: loggableError(notifyErr) },
        "voice over-cap note failed; the text reply stands",
      );
    }
    return err({ kind: "refused" });
  }
  const { audio, mediaType } = await tts.provider.tts({
    text: reply.text,
    voice: tts.voice,
    model: tts.model,
    format: "ogg",
  });
  return ok({ kind: "voice", audio: { audio, mediaType } });
}

/**
 * Download every ref, logging and skipping the ones that fail, so one S3 miss
 * doesn't block the others.
 */
async function downloadEach<Ref extends { path: string }, Out>(
  attachments: Pick<AttachmentStore, "download">,
  refs: ReadonlyArray<Ref>,
  toOutbound: (ref: Ref, data: Buffer) => Out,
  failureMessage: string,
  turnLogger: Logger,
): Promise<Out[]> {
  const settled = await Promise.allSettled(
    refs.map(async (ref) => toOutbound(ref, await attachments.download(ref.path))),
  );
  for (const [i, r] of settled.entries()) {
    if (r.status === "rejected") {
      turnLogger.error({ err: loggableError(r.reason), path: refs[i]?.path }, failureMessage);
    }
  }
  return settled.filter((r) => r.status === "fulfilled").map((r) => r.value);
}
