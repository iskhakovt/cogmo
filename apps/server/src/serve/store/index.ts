import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { type egressListenerFailure, serveHeartbeats, serveInstances } from "./schema.js";

export type EgressListenerFailure = (typeof egressListenerFailure.enumValues)[number];

/** Past this without a heartbeat, a `listening` row counts for nothing: three missed. */
const HEARTBEAT_FRESH = sql.raw("interval '90 seconds'");

export interface ServeStore {
  /** Record this process, once; every other record of the process keys on the id. */
  insertInstance(tx: Transaction): Promise<string>;

  /**
   * The proxy holder takes the listener up: its row goes `starting` and every
   * other instance's `stopped`, since the proxy lock admits one holder.
   */
  startListener(tx: Transaction, instanceId: string): Promise<void>;
  /** `starting` → `listening`. Returns whether it moved. */
  listenerListening(tx: Transaction, instanceId: string): Promise<boolean>;
  /** `starting` or `listening` → `failed`. Returns whether it moved. */
  listenerFailed(
    tx: Transaction,
    instanceId: string,
    failure: EgressListenerFailure,
  ): Promise<boolean>;
  /** Any → `stopped`. */
  listenerStopped(tx: Transaction, instanceId: string): Promise<void>;
  /** Still `listening`. Returns false when the row says otherwise. */
  heartbeat(tx: Transaction, instanceId: string): Promise<boolean>;

  /** The heartbeat row of a listener that is up, or null when none is. */
  getLiveListener(tx: Transaction): Promise<{ id: string } | null>;
}

export class DrizzleServeStore implements ServeStore {
  async insertInstance(tx: Transaction): Promise<string> {
    return single(await tx.insert(serveInstances).values({}).returning({ id: serveInstances.id }))
      .id;
  }

  async startListener(tx: Transaction, instanceId: string): Promise<void> {
    await tx
      .update(serveHeartbeats)
      .set({ egressListener: "stopped", failure: null })
      .where(
        and(
          ne(serveHeartbeats.instanceId, instanceId),
          ne(serveHeartbeats.egressListener, "stopped"),
        ),
      );
    const starting = {
      egressListener: "starting",
      failure: null,
      heartbeatAt: sql`now()`,
    } as const;
    await tx
      .insert(serveHeartbeats)
      .values({ instanceId, ...starting })
      .onConflictDoUpdate({ target: serveHeartbeats.instanceId, set: starting });
  }

  async listenerListening(tx: Transaction, instanceId: string): Promise<boolean> {
    const moved = await tx
      .update(serveHeartbeats)
      .set({ egressListener: "listening", heartbeatAt: sql`now()` })
      .where(
        and(
          eq(serveHeartbeats.instanceId, instanceId),
          eq(serveHeartbeats.egressListener, "starting"),
        ),
      )
      .returning({ id: serveHeartbeats.id });
    return moved.length > 0;
  }

  async listenerFailed(
    tx: Transaction,
    instanceId: string,
    failure: EgressListenerFailure,
  ): Promise<boolean> {
    const moved = await tx
      .update(serveHeartbeats)
      .set({ egressListener: "failed", failure, heartbeatAt: sql`now()` })
      .where(
        and(
          eq(serveHeartbeats.instanceId, instanceId),
          inArray(serveHeartbeats.egressListener, ["starting", "listening"]),
        ),
      )
      .returning({ id: serveHeartbeats.id });
    return moved.length > 0;
  }

  async listenerStopped(tx: Transaction, instanceId: string): Promise<void> {
    await tx
      .update(serveHeartbeats)
      .set({ egressListener: "stopped", failure: null, heartbeatAt: sql`now()` })
      .where(eq(serveHeartbeats.instanceId, instanceId));
  }

  async heartbeat(tx: Transaction, instanceId: string): Promise<boolean> {
    const beat = await tx
      .update(serveHeartbeats)
      .set({ heartbeatAt: sql`now()` })
      .where(
        and(
          eq(serveHeartbeats.instanceId, instanceId),
          eq(serveHeartbeats.egressListener, "listening"),
        ),
      )
      .returning({ id: serveHeartbeats.id });
    return beat.length > 0;
  }

  async getLiveListener(tx: Transaction): Promise<{ id: string } | null> {
    const [row] = await tx
      .select({ id: serveHeartbeats.id })
      .from(serveHeartbeats)
      .where(
        and(
          eq(serveHeartbeats.egressListener, "listening"),
          gt(serveHeartbeats.heartbeatAt, sql`now() - ${HEARTBEAT_FRESH}`),
        ),
      )
      .limit(1);
    return row ?? null;
  }
}
