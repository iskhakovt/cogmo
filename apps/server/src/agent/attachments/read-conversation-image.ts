import { err, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import type { AttachmentStore, AttachmentUnreadable } from "../../transport/attachment-store.js";
import { turnOfObject } from "../generated-objects.js";
import type { TranscriptStore } from "../store/transcript.js";
import type { TurnStore } from "../store/turns.js";

/** Why a path gave no image: the conversation has none by it, or the object can never be read. */
export type ConversationImageError = { kind: "not_in_conversation" } | AttachmentUnreadable;

/**
 * Reads a stored image for a conversation's tool call, which names it by a
 * path the model supplies.
 */
export type ReadConversationImage = (
  args: { conversationId: string; path: string },
  opts?: { signal?: AbortSignal },
) => Promise<Result<Buffer, ConversationImageError>>;

export interface ReadConversationImageDeps {
  runInTx: Transactor;
  store: Pick<TranscriptStore, "hasImage"> & Pick<TurnStore, "getTurn">;
  attachments: Pick<AttachmentStore, "read">;
}

/**
 * The bytes at `path`, for an image a user sent in the conversation or an
 * object one of its own turns wrote (`writeGeneratedObject`), which may be a
 * document: the caller checks that the bytes are an image. Any other path is refused before storage is asked,
 * whether or not an object is there. A transient storage failure throws.
 */
export async function readConversationImage(
  deps: ReadConversationImageDeps,
  { conversationId, path }: { conversationId: string; path: string },
  opts: { signal?: AbortSignal } = {},
): Promise<Result<Buffer, ConversationImageError>> {
  const turnId = turnOfObject(path);
  const held = await deps.runInTx(async (tx) =>
    turnId === null
      ? deps.store.hasImage(tx, conversationId, path)
      : (await deps.store.getTurn(tx, turnId))?.conversationId === conversationId,
  );
  return held ? deps.attachments.read(path, opts) : err({ kind: "not_in_conversation" });
}
