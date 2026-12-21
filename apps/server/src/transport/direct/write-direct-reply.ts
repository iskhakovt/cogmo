import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { AttachmentStore } from "../attachment-store.js";
import type {
  DirectReplyAppend,
  DirectReplyImages,
  NewDirectReply,
  TransportStore,
} from "../store/index.js";
import { parseClientAddress } from "./client-address.js";
import type { DirectReplySignal } from "./reply-signal.js";

export interface WriteDirectReplyDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "appendDirectReply" | "probeDirectReply">;
  attachments: Pick<AttachmentStore, "put">;
  signal: Pick<DirectReplySignal, "notify">;
}

/** A text entry: the turn's reply, or a notice with no message behind it. */
export type DirectTextReply =
  | { kind: "reply"; messageId: string; text: string; images: DirectReplyImages }
  | { kind: "notice"; text: string };

/** The clip of a reply's voice delivery. */
export interface DirectVoiceReply {
  messageId: string;
  audio: Buffer;
  mediaType: string;
}

/** The key a message's clip is stored under: one object per message, so a retried upload overwrites it. */
export function directVoiceStem(messageId: string): string {
  return `direct-voice/${messageId}`;
}

/**
 * Write a `reply` or `notice` entry to the feed of the client whose session
 * `platformAddress` is (design/transport/direct-ingress.md → Replies), then
 * wake its polls. A retried `reply` finds its entry and writes nothing.
 */
export async function writeDirectReply(
  deps: WriteDirectReplyDeps,
  args: { platformAddress: string; reply: DirectTextReply },
): Promise<DirectReplyAppend> {
  const clientId = clientOf(args.platformAddress);
  const entry: NewDirectReply = { clientId, platformAddress: args.platformAddress, ...args.reply };
  return append(deps, entry);
}

/**
 * Write a `voice` entry: read for it first and return when the client is
 * revoked or already has it, else upload the clip under the message's key and
 * insert the entry naming it. The upload comes before the insert, so a
 * committed entry names an object an attempt wrote.
 */
export async function writeDirectVoice(
  deps: WriteDirectReplyDeps,
  args: { platformAddress: string; voice: DirectVoiceReply },
): Promise<DirectReplyAppend> {
  const clientId = clientOf(args.platformAddress);
  const { messageId, audio, mediaType } = args.voice;
  const probe = await deps.runInTx((tx) =>
    deps.transportStore.probeDirectReply(tx, { clientId, messageId, kind: "voice" }),
  );
  return match(probe)
    .returnType<Promise<DirectReplyAppend>>()
    .with({ kind: "exists" }, { kind: "revoked" }, { kind: "no_client" }, async (found) => found)
    .with({ kind: "absent" }, async () => {
      const key = await deps.attachments.put(directVoiceStem(messageId), audio, mediaType);
      return append(deps, {
        clientId,
        platformAddress: args.platformAddress,
        kind: "voice",
        messageId,
        voice: { key, mediaType },
      });
    })
    .exhaustive();
}

async function append(deps: WriteDirectReplyDeps, entry: NewDirectReply) {
  const appended = await deps.runInTx((tx) => deps.transportStore.appendDirectReply(tx, entry));
  // After the commit, so a woken poll's read sees the entry.
  if (appended.kind === "appended") deps.signal.notify(entry.clientId);
  return appended;
}

function clientOf(platformAddress: string): string {
  const client = parseClientAddress(platformAddress);
  if (client === null) throw new Error("a feed entry for a session that is no client's");
  return client.clientId;
}
