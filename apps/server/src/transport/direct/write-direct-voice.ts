import { createHash } from "node:crypto";
import { match } from "ts-pattern";
import type { AttachmentStem, AttachmentStore } from "../attachment-store.js";
import type { DirectReplyAppend } from "../store/index.js";
import {
  type AppendDirectReplyDeps,
  appendDirectReply,
  feedClientOf,
} from "./append-direct-reply.js";
import type { DirectFeedStore } from "./feed-store.js";

export interface WriteDirectVoiceDeps extends AppendDirectReplyDeps {
  feed: Pick<DirectFeedStore, "append" | "probe">;
  attachments: Pick<AttachmentStore, "put">;
}

/** The clip of a reply's voice delivery. */
export interface DirectVoiceReply {
  messageId: string;
  audio: Buffer;
  mediaType: string;
}

/**
 * The key a message's clip to one address is stored under: one object per
 * message and address, so a retried upload replaces it (speech is synthesized
 * per attempt, so with a fresh rendering of the same text) and two addresses on
 * one conversation keep their own clips. The address enters as a digest, since
 * a client names it freely.
 */
function directVoiceStem(messageId: string, platformAddress: string): AttachmentStem {
  return `direct-voice/${messageId}/${createHash("sha256").update(platformAddress).digest("hex")}`;
}

/**
 * Write a `voice` entry: read for it first and return when the client is
 * revoked or already has it, else upload the clip under the message's key and
 * append the entry naming it. The upload comes before the append, so a
 * committed entry names an object an attempt wrote.
 */
export async function writeDirectVoice(
  deps: WriteDirectVoiceDeps,
  args: { platformAddress: string; voice: DirectVoiceReply },
): Promise<DirectReplyAppend> {
  const clientId = feedClientOf(args.platformAddress);
  const { messageId, audio, mediaType } = args.voice;
  const probe = await deps.feed.probe({
    clientId,
    platformAddress: args.platformAddress,
    messageId,
    kind: "voice",
  });
  return match(probe)
    .returnType<Promise<DirectReplyAppend>>()
    .with({ kind: "exists" }, { kind: "revoked" }, { kind: "no_client" }, async (found) => found)
    .with({ kind: "absent" }, async () => {
      const key = await deps.attachments.put(
        directVoiceStem(messageId, args.platformAddress),
        audio,
        mediaType,
      );
      return appendDirectReply(deps, {
        clientId,
        platformAddress: args.platformAddress,
        kind: "voice",
        messageId,
        voice: { key, mediaType },
      });
    })
    .exhaustive();
}
