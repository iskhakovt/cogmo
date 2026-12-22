import type { Sql } from "postgres";
import { single } from "../../db/helpers.js";
import { abortable } from "../../util/abortable.js";

/**
 * The advisory lock whose holder runs the database's one egress proxy
 * (design/skills.md → Egress proxy → Proxy holder). Beside
 * `BOOTSTRAP_LOCK_KEY`, outside the int4 range `hashtext` keys occupy.
 */
export const EGRESS_PROXY_LOCK_KEY = 427_070_811_505;

/** Past this, a check of the lock counts as the lock lost. */
const CHECK_TIMEOUT_MS = 10_000;

export interface HeldProxyLock {
  /** Whether the lock is still this process's; false when that cannot be told. */
  held(): Promise<boolean>;
  release(): Promise<void>;
}

export interface EgressProxyLock {
  /** The lock, or null while another process holds it. */
  tryTake(): Promise<HeldProxyLock | null>;
}

/**
 * The lock on a client of its own, which `connect` opens with one connection
 * that is never recycled: the lock lives and dies with that connection. The
 * client reconnects by itself, so `held` asks for the lock, not for an answer.
 */
export function egressProxyLock(connect: () => Sql): EgressProxyLock {
  return {
    tryTake: async () => {
      const session = connect();
      const close = () => session.end({ timeout: 1 });
      try {
        const { taken } = single(
          await session<{ taken: boolean }[]>`
            SELECT pg_try_advisory_lock(${EGRESS_PROXY_LOCK_KEY}) AS taken`,
        );
        if (!taken) {
          await close();
          return null;
        }
      } catch (e) {
        await close();
        throw e;
      }
      return {
        held: () =>
          abortable(holds(session), AbortSignal.timeout(CHECK_TIMEOUT_MS)).catch(() => false),
        release: close,
      };
    },
  };
}

async function holds(session: Sql): Promise<boolean> {
  const rows = await session`
    SELECT 1 FROM pg_locks
    WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid() AND objsubid = 1
      AND ((classid::bigint << 32) | objid::bigint) = ${EGRESS_PROXY_LOCK_KEY}`;
  return rows.length > 0;
}
