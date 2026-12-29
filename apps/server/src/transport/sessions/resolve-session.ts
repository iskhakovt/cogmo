import { match } from "ts-pattern";
import type { AgentStore } from "../../agent/store/index.js";
import type { Transaction } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { Session, TransportStore } from "../store/index.js";

export interface ResolveSessionDeps {
  transportStore: Pick<TransportStore, "resolveSession" | "closeSession">;
  agentStore: Pick<AgentStore, "getLastMessageTime">;
}

export interface ResolveSessionArgs {
  channelId: string;
  platformAddress: string;
  /** Idle window after the later of the session's opening and the conversation's last message or skill result; `0` disables rotation. */
  idleTimeoutMs: number;
}

/**
 * The address's active session, or null. A session quiet past the idle window
 * is closed here (lazy rotation) and null is returned, so the inbound that
 * found it starts a fresh conversation. Opening a session counts as activity:
 * a user who resumes an old conversation is engaged with it before the first
 * message. A `receive: "all"` session never idles out: its sends name their
 * conversation, so a fresh one could not take them. The lookup, the idle
 * check and the close share the caller's transaction; of two inbounds racing
 * to close one stale session, the loser's retry reads the address afresh.
 */
export async function resolveSession(
  deps: ResolveSessionDeps,
  tx: Transaction,
  args: ResolveSessionArgs,
): Promise<Session | null> {
  const active = await deps.transportStore.resolveSession(tx, args.channelId, args.platformAddress);
  if (!active) return null;
  const { openedAt, ...session } = active;
  if (args.idleTimeoutMs <= 0 || session.receive === "all") return session;

  const lastMessageAt = await deps.agentStore.getLastMessageTime(tx, session.conversationId);
  if (!lastMessageAt) return session;
  const lastActivityMs = Math.max(openedAt.getTime(), lastMessageAt.getTime());
  if (Date.now() - lastActivityMs <= args.idleTimeoutMs) return session;

  const fields = { sessionId: session.id, conversationId: session.conversationId };
  match(await deps.transportStore.closeSession(tx, session.id))
    .with({ kind: "closed" }, () =>
      logger.warn(fields, "session idle-expired via safety net (idle timer may have failed)"),
    )
    .with({ kind: "stale" }, { kind: "not_found" }, (missed) =>
      logger.info({ ...fields, ...missed }, "idle session was already closed"),
    )
    .exhaustive();
  return null;
}
