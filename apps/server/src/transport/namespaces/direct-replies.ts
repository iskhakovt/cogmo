import type { DirectReplyPage } from "@cogmo/contracts";
import type { Result } from "neverthrow";
import type { AttachmentStore } from "../attachment-store.js";
import type { DirectAppendQueue } from "../direct/append-queue.js";
import { createDirectFeedStore } from "../direct/feed-store.js";
import { type DirectPollError, pollDirectReplies } from "../direct/poll-direct-replies.js";
import type { DirectReplySignal } from "../direct/reply-signal.js";
import { type DirectTextReply, writeDirectReply } from "../direct/write-direct-reply.js";
import { type DirectVoiceReply, writeDirectVoice } from "../direct/write-direct-voice.js";
import type { DirectReplyAppend } from "../store/index.js";
import type { TransportContext } from "./context.js";

/** The Direct reply feed (design/transport/direct-ingress.md → Replies): the adapter writes it, the route polls it. */
export interface DirectRepliesNamespace {
  /** Write a `reply` or `notice` entry to the feed of the client whose session `platformAddress` is. */
  write(platformAddress: string, reply: DirectTextReply): Promise<DirectReplyAppend>;
  /** Upload the clip unless the entry exists, then write the `voice` entry naming it. */
  writeVoice(platformAddress: string, voice: DirectVoiceReply): Promise<DirectReplyAppend>;
  /**
   * The page after `after` of the feed of the client holding `tokenHash`;
   * an empty read waits up to `waitMs` for an entry, or until `abort`.
   */
  poll(
    tokenHash: string,
    after: number,
    waitMs: number,
    abort: AbortSignal,
  ): Promise<Result<DirectReplyPage, DirectPollError>>;
}

export function createDirectReplies(
  deps: Pick<TransportContext, "runInTx" | "transportStore"> & {
    attachments: AttachmentStore;
    signal: DirectReplySignal;
    appendQueue: DirectAppendQueue;
  },
): DirectRepliesNamespace {
  // The writes reach the database only through `feed`; the poll reads with
  // the store, binding no entry text and no address.
  const writes = {
    feed: createDirectFeedStore(deps),
    attachments: deps.attachments,
    appendQueue: deps.appendQueue,
    signal: deps.signal,
  };
  return {
    write: (platformAddress, reply) => writeDirectReply(writes, { platformAddress, reply }),
    writeVoice: (platformAddress, voice) => writeDirectVoice(writes, { platformAddress, voice }),
    poll: (tokenHash, after, waitMs, abort) =>
      pollDirectReplies(deps, { tokenHash, after, waitMs, abort }),
  };
}
