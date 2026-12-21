import type { DirectReplyAppend, DirectReplyImages, NewDirectReply } from "../store/index.js";
import {
  type AppendDirectReplyDeps,
  appendDirectReply,
  feedClientOf,
} from "./append-direct-reply.js";

/** A text entry: the turn's reply, or a notice with no message behind it. */
export type DirectTextReply =
  | { kind: "reply"; messageId: string; text: string; images: DirectReplyImages }
  | { kind: "notice"; text: string };

/**
 * Write a `reply` or `notice` entry to the feed of the client whose session
 * `platformAddress` is (design/transport/direct-ingress.md → Replies), then
 * wake its polls. A retried `reply` finds its entry and writes nothing.
 */
export async function writeDirectReply(
  deps: AppendDirectReplyDeps,
  args: { platformAddress: string; reply: DirectTextReply },
): Promise<DirectReplyAppend> {
  const entry: NewDirectReply = {
    clientId: feedClientOf(args.platformAddress),
    platformAddress: args.platformAddress,
    ...args.reply,
  };
  return appendDirectReply(deps, entry);
}
