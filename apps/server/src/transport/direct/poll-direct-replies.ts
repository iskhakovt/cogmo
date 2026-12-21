import type { DirectReply, DirectReplyPage } from "@cogmo/contracts";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { AttachmentStore } from "../attachment-store.js";
import type { DirectReplyRow, TransportStore } from "../store/index.js";
import { parseClientAddress } from "./client-address.js";
import type { DirectReplySignal } from "./reply-signal.js";

/** Entries a page holds at most. */
export const DIRECT_PAGE_MAX_ENTRIES = 50;

/** The decoded bytes past which a page ends: its last entry is the one that reaches it. */
export const DIRECT_PAGE_MAX_BYTES = 16 * 1024 * 1024;

/** Why a poll answered nothing. */
export type DirectPollError =
  /** No active client holds the token, at the poll's start, a wake or its cutoff. */
  { kind: "unauthorized" };

export interface PollDirectRepliesDeps {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "findActiveDirectClient" | "listDirectReplies">;
  attachments: Pick<AttachmentStore, "read">;
  signal: Pick<DirectReplySignal, "register">;
}

export interface PollDirectRepliesArgs {
  /** SHA-256 of the bearer token the request presented. */
  tokenHash: string;
  /** The position the client has read to. */
  after: number;
  /** How long an empty read waits for an entry. */
  waitMs: number;
  /** Ends a wait or a page's reads with an empty page: a shutdown, or the client gone. */
  abort: AbortSignal;
}

/**
 * Read the client's feed after `after` (design/transport/direct-ingress.md →
 * Replies → Read). An empty read waits up to `waitMs` for an entry: the
 * waiter registers before each read, so an entry committing between the read
 * and the wait wakes it, and a woken poll checks the token again and reads
 * again. A page with entries is answered only if the token still holds an
 * active client after its bytes are gathered, in a fresh transaction: that
 * read is the poll's authorization cutoff. `abort` ends the poll with an
 * empty page wherever it is, a page's object reads included.
 */
export async function pollDirectReplies(
  deps: PollDirectRepliesDeps,
  args: PollDirectRepliesArgs,
): Promise<Result<DirectReplyPage, DirectPollError>> {
  const deadline = performance.now() + args.waitMs;
  const empty: DirectReplyPage = { position: args.after, replies: [] };
  for (;;) {
    const client = await activeClient(deps, args.tokenHash);
    if (client === undefined) return err({ kind: "unauthorized" });

    const waiter = deps.signal.register(client.id);
    try {
      const rows = await deps.runInTx((tx) =>
        deps.transportStore.listDirectReplies(tx, {
          clientId: client.id,
          after: args.after,
          limit: DIRECT_PAGE_MAX_ENTRIES,
        }),
      );
      if (rows.length > 0) {
        const page = await gatherPage(deps.attachments, rows, args.abort).catch(
          (error: unknown) => {
            // A read the abort ended answers nothing; any other failure surfaces.
            if (isAbortRejection(error, args.abort)) return null;
            throw error;
          },
        );
        if (page === null || args.abort.aborted) return ok(empty);
        const cutoff = await activeClient(deps, args.tokenHash);
        if (args.abort.aborted) return ok(empty);
        return cutoff === undefined ? err({ kind: "unauthorized" }) : ok(page);
      }
      const woken = await waitFor(waiter.woken, deadline - performance.now(), args.abort);
      if (!woken) return ok(empty);
    } finally {
      waiter.dispose();
    }
  }
}

/**
 * Whether `error` is `signal`'s abort: its reason, or the `AbortError` a client
 * library throws for it. Anything else is a failure of its own, even once
 * `signal` has fired.
 */
export function isAbortRejection(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  return error === signal.reason || (error instanceof Error && error.name === "AbortError");
}

function activeClient(deps: PollDirectRepliesDeps, tokenHash: string) {
  return deps.runInTx((tx) => deps.transportStore.findActiveDirectClient(tx, tokenHash));
}

/** Whether `woken` settled before `ms` elapsed or `abort` fired. */
async function waitFor(woken: Promise<void>, ms: number, abort: AbortSignal): Promise<boolean> {
  if (ms <= 0 || abort.aborted) return false;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      woken.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
        onAbort = () => resolve(false);
        abort.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) abort.removeEventListener("abort", onAbort);
  }
}

/**
 * The page the rows make: each entry with its objects' bytes, ending with the
 * entry whose reads take the page to {@link DIRECT_PAGE_MAX_BYTES} or past it.
 * An entry an object of which can never be read is `expired`, with no bytes;
 * what it did read still counts against the page. Null once `abort` fires.
 */
async function gatherPage(
  attachments: Pick<AttachmentStore, "read">,
  rows: ReadonlyArray<DirectReplyRow>,
  abort: AbortSignal,
): Promise<DirectReplyPage | null> {
  const replies: DirectReply[] = [];
  let bytes = 0;
  for (const row of rows) {
    const keys = [...row.images.map((image) => image.key), ...(row.voice ? [row.voice.key] : [])];
    const objects: Buffer[] = [];
    let expired = false;
    for (const key of keys) {
      if (abort.aborted) return null;
      const read = await attachments.read(key, { signal: abort });
      if (read.isErr()) {
        bytes += match(read.error)
          .with({ kind: "missing" }, () => 0)
          .with({ kind: "undecryptable" }, (unreadable) => unreadable.bytes)
          .exhaustive();
        expired = true;
        break;
      }
      objects.push(read.value);
      bytes += read.value.length;
    }
    replies.push(toReply(row, expired ? [] : objects, expired));
    if (bytes >= DIRECT_PAGE_MAX_BYTES) break;
  }
  const last = replies.at(-1);
  if (last === undefined) throw new Error("a page gathered from no rows");
  return { position: last.position, replies };
}

/** The row on the wire; `objects` are its images' bytes, then its voice's, or none when expired. */
function toReply(
  row: DirectReplyRow,
  objects: ReadonlyArray<Buffer>,
  expired: boolean,
): DirectReply {
  const address = parseClientAddress(row.platformAddress)?.address;
  if (address === undefined) throw new Error(`feed entry ${row.position} on no client's address`);
  const inline = (data: Buffer | undefined, mediaType: string) =>
    data === undefined ? [] : [{ data: data.toString("base64"), mediaType }];
  return match(row)
    .returnType<DirectReply>()
    .with({ kind: "reply" }, ({ position, messageId, text, images }) => ({
      kind: "reply",
      position,
      address,
      messageId: messageIdOf(position, messageId),
      text,
      images: images.flatMap((image, i) => inline(objects[i], image.mediaType)),
      expired,
    }))
    .with({ kind: "voice" }, ({ position, messageId, voice }) => ({
      kind: "voice",
      position,
      address,
      messageId: messageIdOf(position, messageId),
      voice: voice === null ? null : (inline(objects[0], voice.mediaType)[0] ?? null),
      expired,
    }))
    .with({ kind: "notice" }, ({ position, text }) => ({ kind: "notice", position, address, text }))
    .exhaustive();
}

/** A `reply` or `voice` entry's message, which the row's CHECK guarantees. */
function messageIdOf(position: number, messageId: string | null): string {
  if (messageId === null) throw new Error(`feed entry ${position} has no message`);
  return messageId;
}
