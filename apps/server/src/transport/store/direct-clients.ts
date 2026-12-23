import { and, asc, eq, inArray, like, notExists, sql } from "drizzle-orm";
import { err, ok, type Result } from "neverthrow";
import type { Transaction } from "../../db/index.js";
import {
  ACTIVE_DIRECT_CLIENT,
  channelSessions,
  channels,
  type DirectClientStatus,
  directClients,
  directReplyCursors,
} from "./schema.js";

/** A Direct client as `cogmo direct-client list` shows it. */
export interface DirectClientRow {
  id: string;
  name: string;
  status: DirectClientStatus;
  createdAt: Date;
  revokedAt: Date | null;
}

/** The `direct_clients` registry. See design/transport/direct-ingress.md → Clients. */
export interface DirectClientStore {
  /**
   * Insert an active client and its reply cursor at position 0. `name_taken`
   * when an active client holds the name; nothing is written then.
   */
  insertDirectClient(
    tx: Transaction,
    params: { name: string; tokenHash: string },
  ): Promise<Result<{ id: string }, { kind: "name_taken" }>>;

  /** Replace the active client's token hash. `not_found` when no active one has the name. */
  rotateDirectClientToken(
    tx: Transaction,
    params: { name: string; tokenHash: string },
  ): Promise<Result<{ id: string }, { kind: "not_found" }>>;

  /** Move the active client to `revoked`. `not_found` when no active one has the name. */
  revokeDirectClient(
    tx: Transaction,
    params: { name: string; now: Date },
  ): Promise<Result<{ id: string }, { kind: "not_found" }>>;

  /** Close every active session at one of the client's addresses. */
  closeDirectClientSessions(tx: Transaction, clientId: string): Promise<void>;

  /** Every client, active and revoked, oldest first. */
  listDirectClients(tx: Transaction): Promise<ReadonlyArray<DirectClientRow>>;

  /**
   * The active client holding `tokenHash`, its row taken `FOR SHARE`, so a
   * rotate or revoke waits for the caller's commit, and one committed after
   * the caller's snapshot raises `40001`.
   */
  lockActiveDirectClient(tx: Transaction, tokenHash: string): Promise<{ id: string } | undefined>;

  /** The active client holding `tokenHash`, read without a lock: a read-only route's auth. */
  findActiveDirectClient(tx: Transaction, tokenHash: string): Promise<{ id: string } | undefined>;
}

/** The conditional-UPDATE guard: the one active client holding `name`. */
function isActiveNamed(name: string) {
  return and(eq(directClients.name, name), eq(directClients.status, "active"));
}

/** The auth read: the active client holding `tokenHash`. */
function isActiveHolding(tokenHash: string) {
  return and(eq(directClients.tokenHash, tokenHash), eq(directClients.status, "active"));
}

/**
 * A `channel_sessions` filter that leaves out a revoked Direct client's
 * sessions, whatever their status: nobody can read what is sent there. One
 * can be active still, such as one opened while the revoke committed.
 */
export function notAtRevokedClient(tx: Transaction) {
  return notExists(
    tx
      .select({ x: sql<number>`1` })
      .from(directClients)
      .innerJoin(channels, eq(channels.type, "direct"))
      .where(
        and(
          eq(directClients.status, "revoked"),
          eq(channels.id, channelSessions.channelId),
          // An address `clientAddress` built (`direct/client-address.ts`).
          like(channelSessions.platformAddress, sql`${directClients.id} || '/%'`),
        ),
      ),
  );
}

export class DrizzleDirectClientStore implements DirectClientStore {
  async insertDirectClient(
    tx: Transaction,
    params: { name: string; tokenHash: string },
  ): Promise<Result<{ id: string }, { kind: "name_taken" }>> {
    const [row] = await tx
      .insert(directClients)
      .values({ ...params, status: "active" })
      .onConflictDoNothing({ target: directClients.name, where: ACTIVE_DIRECT_CLIENT })
      .returning({ id: directClients.id });
    if (row === undefined) return err({ kind: "name_taken" });
    await tx.insert(directReplyCursors).values({ clientId: row.id, nextPosition: 0 });
    return ok(row);
  }

  async rotateDirectClientToken(
    tx: Transaction,
    params: { name: string; tokenHash: string },
  ): Promise<Result<{ id: string }, { kind: "not_found" }>> {
    const [row] = await tx
      .update(directClients)
      .set({ tokenHash: params.tokenHash })
      .where(isActiveNamed(params.name))
      .returning({ id: directClients.id });
    return row === undefined ? err({ kind: "not_found" }) : ok(row);
  }

  async revokeDirectClient(
    tx: Transaction,
    params: { name: string; now: Date },
  ): Promise<Result<{ id: string }, { kind: "not_found" }>> {
    const [row] = await tx
      .update(directClients)
      .set({ status: "revoked", revokedAt: params.now })
      .where(isActiveNamed(params.name))
      .returning({ id: directClients.id });
    return row === undefined ? err({ kind: "not_found" }) : ok(row);
  }

  async closeDirectClientSessions(tx: Transaction, clientId: string): Promise<void> {
    // Locked in the order a rotation takes them (`findReachableChannelsForUserProfile`), so the
    // two can't deadlock.
    const sessions = await tx
      .select({ id: channelSessions.id })
      .from(channelSessions)
      .where(
        and(
          inArray(
            channelSessions.channelId,
            tx.select({ id: channels.id }).from(channels).where(eq(channels.type, "direct")),
          ),
          // The client id is a UUID, so the prefix holds no LIKE wildcard.
          like(channelSessions.platformAddress, `${clientId}/%`),
          eq(channelSessions.status, "active"),
        ),
      )
      .orderBy(asc(channelSessions.channelId), asc(channelSessions.platformAddress))
      .for("update");
    const ids = sessions.map(({ id }) => id);
    await tx
      .update(channelSessions)
      .set({ status: "closed" })
      .where(and(inArray(channelSessions.id, ids), eq(channelSessions.status, "active")));
  }

  async listDirectClients(tx: Transaction): Promise<ReadonlyArray<DirectClientRow>> {
    return tx
      .select({
        id: directClients.id,
        name: directClients.name,
        status: directClients.status,
        createdAt: directClients.createdAt,
        revokedAt: directClients.revokedAt,
      })
      .from(directClients)
      .orderBy(asc(directClients.createdAt), asc(directClients.id));
  }

  async lockActiveDirectClient(
    tx: Transaction,
    tokenHash: string,
  ): Promise<{ id: string } | undefined> {
    const [row] = await tx
      .select({ id: directClients.id })
      .from(directClients)
      .where(isActiveHolding(tokenHash))
      .for("share");
    return row;
  }

  async findActiveDirectClient(
    tx: Transaction,
    tokenHash: string,
  ): Promise<{ id: string } | undefined> {
    const [row] = await tx
      .select({ id: directClients.id })
      .from(directClients)
      .where(isActiveHolding(tokenHash));
    return row;
  }
}
