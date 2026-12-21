import { and, asc, eq, gt, lt } from "drizzle-orm";
import { match } from "ts-pattern";
import type { z } from "zod";
import type { Transaction } from "../../db/index.js";
import {
  type DirectReplyImagesSchema,
  type DirectReplyKind,
  type DirectReplyVoiceSchema,
  directClients,
  directReplies,
  directReplyCursors,
} from "./schema.js";

/** The objects a feed entry names. */
export type DirectReplyImages = z.infer<typeof DirectReplyImagesSchema>;
export type DirectReplyVoice = z.infer<typeof DirectReplyVoiceSchema>;

/** A feed entry to write, by kind; the position is the store's to assign. */
export type NewDirectReply = {
  clientId: string;
  platformAddress: string;
} & (
  | { kind: "reply"; messageId: string; text: string; images: DirectReplyImages }
  | { kind: "voice"; messageId: string; voice: DirectReplyVoice }
  | { kind: "notice"; text: string }
);

/**
 * What an append did. `appended` wrote the entry at `position`; `exists`
 * found a `reply` or `voice` for the message already; `revoked` found the
 * client revoked; `no_client` found no cursor row for the id. Only
 * `appended` wrote anything.
 */
export type DirectReplyAppend =
  | { kind: "appended"; position: number }
  | { kind: "exists" }
  | { kind: "revoked" }
  | { kind: "no_client" };

/** What `probeDirectReply` found: an append's refusal, or `absent`. */
export type DirectReplyProbe =
  Exclude<DirectReplyAppend, { kind: "appended" }> | { kind: "absent" };

/** A feed entry as the poll reads it. */
export interface DirectReplyRow {
  position: number;
  platformAddress: string;
  kind: DirectReplyKind;
  messageId: string | null;
  text: string;
  images: DirectReplyImages;
  voice: DirectReplyVoice | null;
}

/** An entry past retention: what the sweep deletes, object first. */
export interface ExpiredDirectReply {
  id: string;
  voice: DirectReplyVoice | null;
}

/** `direct_replies` and its cursor rows. See design/transport/direct-ingress.md → Replies. */
export interface DirectReplyStore {
  /**
   * Write `entry` at the client's next position. Takes the client's cursor
   * row `FOR UPDATE` as its first statement, so the caller's transaction must
   * open with it: a delivery for the same client that commits meanwhile makes
   * that lock wait, then raise `40001`, and the retry sees its entry. Then
   * reads the client's status unlocked, checks a `reply` or `voice` for an
   * existing entry of the message at its address, and writes the row and the cursor.
   */
  appendDirectReply(tx: Transaction, entry: NewDirectReply): Promise<DirectReplyAppend>;

  /**
   * What an append of the message's `kind` entry would meet, read without a
   * lock: a voice delivery's read before it uploads. `absent` is no verdict;
   * the append decides under the cursor lock.
   */
  probeDirectReply(
    tx: Transaction,
    params: {
      clientId: string;
      platformAddress: string;
      messageId: string;
      kind: "reply" | "voice";
    },
  ): Promise<DirectReplyProbe>;

  /** The client's entries past `after`, in position order, at most `limit`. */
  listDirectReplies(
    tx: Transaction,
    params: { clientId: string; after: number; limit: number },
  ): Promise<ReadonlyArray<DirectReplyRow>>;

  /**
   * Entries created before `createdBefore`, oldest first by their UUIDv7 id,
   * after the entry `afterId` (null for the first), at most `limit`.
   */
  listExpiredDirectReplies(
    tx: Transaction,
    params: { createdBefore: Date; afterId: string | null; limit: number },
  ): Promise<ReadonlyArray<ExpiredDirectReply>>;

  /** Delete the entry; false when no row had the id. */
  deleteDirectReply(tx: Transaction, id: string): Promise<boolean>;
}

export class DrizzleDirectReplyStore implements DirectReplyStore {
  async appendDirectReply(tx: Transaction, entry: NewDirectReply): Promise<DirectReplyAppend> {
    const [cursor] = await tx
      .select({ id: directReplyCursors.id, nextPosition: directReplyCursors.nextPosition })
      .from(directReplyCursors)
      .where(eq(directReplyCursors.clientId, entry.clientId))
      .for("update");
    if (cursor === undefined) return { kind: "no_client" };

    const [client] = await tx
      .select({ status: directClients.status })
      .from(directClients)
      .where(eq(directClients.id, entry.clientId));
    // The cursor row's foreign key guarantees the client row.
    if (client === undefined)
      throw new Error(`direct client ${entry.clientId} has a cursor and no row`);
    if (client.status !== "active") return { kind: "revoked" };

    if (entry.kind !== "notice" && (await hasEntry(tx, entry))) {
      return { kind: "exists" };
    }

    const position = cursor.nextPosition + 1;
    await tx
      .update(directReplyCursors)
      .set({ nextPosition: position })
      .where(eq(directReplyCursors.id, cursor.id));
    await tx.insert(directReplies).values({
      clientId: entry.clientId,
      position,
      platformAddress: entry.platformAddress,
      ...entryColumns(entry),
    });
    return { kind: "appended", position };
  }

  async probeDirectReply(
    tx: Transaction,
    params: {
      clientId: string;
      platformAddress: string;
      messageId: string;
      kind: "reply" | "voice";
    },
  ): Promise<DirectReplyProbe> {
    const [client] = await tx
      .select({ status: directClients.status })
      .from(directClients)
      .where(eq(directClients.id, params.clientId));
    if (client === undefined) return { kind: "no_client" };
    if (client.status === "revoked") return { kind: "revoked" };
    return (await hasEntry(tx, params)) ? { kind: "exists" } : { kind: "absent" };
  }

  async listDirectReplies(
    tx: Transaction,
    params: { clientId: string; after: number; limit: number },
  ): Promise<ReadonlyArray<DirectReplyRow>> {
    return tx
      .select({
        position: directReplies.position,
        platformAddress: directReplies.platformAddress,
        kind: directReplies.kind,
        messageId: directReplies.messageId,
        text: directReplies.text,
        images: directReplies.images,
        voice: directReplies.voice,
      })
      .from(directReplies)
      .where(
        and(eq(directReplies.clientId, params.clientId), gt(directReplies.position, params.after)),
      )
      .orderBy(asc(directReplies.position))
      .limit(params.limit);
  }

  async listExpiredDirectReplies(
    tx: Transaction,
    params: { createdBefore: Date; afterId: string | null; limit: number },
  ): Promise<ReadonlyArray<ExpiredDirectReply>> {
    return tx
      .select({ id: directReplies.id, voice: directReplies.voice })
      .from(directReplies)
      .where(
        and(
          lt(directReplies.createdAt, params.createdBefore),
          params.afterId === null ? undefined : gt(directReplies.id, params.afterId),
        ),
      )
      .orderBy(asc(directReplies.id))
      .limit(params.limit);
  }

  async deleteDirectReply(tx: Transaction, id: string): Promise<boolean> {
    const deleted = await tx
      .delete(directReplies)
      .where(eq(directReplies.id, id))
      .returning({ id: directReplies.id });
    return deleted.length > 0;
  }
}

/** Whether the address has the message's entry of `kind`: the key `uq_direct_replies_client_address_message_kind` backs. */
async function hasEntry(
  tx: Transaction,
  key: { clientId: string; platformAddress: string; messageId: string; kind: "reply" | "voice" },
): Promise<boolean> {
  const [row] = await tx
    .select({ id: directReplies.id })
    .from(directReplies)
    .where(
      and(
        eq(directReplies.clientId, key.clientId),
        eq(directReplies.platformAddress, key.platformAddress),
        eq(directReplies.messageId, key.messageId),
        eq(directReplies.kind, key.kind),
      ),
    );
  return row !== undefined;
}

/** The kind's columns, in the shape the CHECKs require. */
function entryColumns(entry: NewDirectReply) {
  return match(entry)
    .with({ kind: "reply" }, ({ kind, messageId, text, images }) => ({
      kind,
      messageId,
      text,
      images,
      voice: null,
    }))
    .with({ kind: "voice" }, ({ kind, messageId, voice }) => ({
      kind,
      messageId,
      text: "",
      images: [],
      voice,
    }))
    .with({ kind: "notice" }, ({ kind, text }) => ({
      kind,
      messageId: null,
      text,
      images: [],
      voice: null,
    }))
    .exhaustive();
}
