/**
 * The chat the user used last, where a message Cogmo starts by itself goes
 * (design/scheduling.md → Fires → Admission, step 3): a scheduled task's fire
 * and a scheduled skill's result follow this one rule. A caller reads the
 * destination, holds it, and lands on it in one transaction.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import type { AgentStore } from "../../agent/store/index.js";
import type { Transaction } from "../../db/index.js";
import type { ReachableChannel, TransportStore } from "../store/index.js";
import { findReachableChats, isTab, type ReachableChatsDeps } from "./reachable-chats.js";
import { rotateSessions } from "./rotate-sessions.js";

export interface DestinationDeps extends ReachableChatsDeps {
  agentStore: Pick<
    AgentStore,
    | "getLastMessageTimes"
    | "findNewestPrivateConversation"
    | "claimNewestConversation"
    | "lockConversation"
    | "lockNewestConversation"
    | "createConversation"
  >;
  transportStore: ReachableChatsDeps["transportStore"] &
    Pick<TransportStore, "lockSession" | "moveSession">;
  idleTimeoutMs: number;
}

/** Whom the message is for, and the profile whose conversation it must land in. */
export interface Recipient {
  userId: string;
  profileId: string;
}

/**
 * Where the message lands, and the `chats` it counted on. A `reuse` keeps the
 * conversation a chat is on in `sessionId` or, with every tab closed (`null`),
 * the user's newest. A `rotate` opens a fresh one and moves `chats` there,
 * none when every tab is closed.
 */
export type Destination =
  | {
      kind: "reuse";
      conversationId: string;
      sessionId: string | null;
      chats: ReadonlyArray<ReachableChannel>;
    }
  | { kind: "rotate"; chats: ReadonlyArray<ReachableChannel> }
  | { kind: "none" };

export type Landing = Exclude<Destination, { kind: "none" }>;

/**
 * Read the user's chats; what it returns says where to land as of a clock
 * sampled after those reads: the conversation of the chat active last, when
 * that is inside the idle timeout or the conversation is empty, moving nothing;
 * otherwise every chat in reach, rotated onto a fresh conversation. Active
 * counts from the later of the session's opening and the conversation's last
 * message or scheduled skill's result, as the idle check on an inbound does
 * (`transport/sessions/resolve-session.ts`).
 */
export async function readDestination(
  tx: Transaction,
  deps: DestinationDeps,
  recipient: Recipient,
): Promise<(now: Date) => Destination> {
  const reachable = await findReachableChats(deps, tx, recipient);
  if (reachable.length === 0) return () => ({ kind: "none" });
  const channels = reachable.filter((channel) => isOpen(deps, channel));
  const newest = reachable.some(isTab)
    ? await deps.agentStore.findNewestPrivateConversation(tx, recipient.userId)
    : undefined;
  // With every tab closed and no other reader, the user next sees their newest
  // conversation, which `/chat` opens, unless that runs another profile.
  // A tab in `channels` was open when it was asked. Asking again could drop the
  // one this read rests on, and the check under the locks would not miss it.
  const read = channels.filter((chat) => isTab(chat) || deps.isSomeoneThere(chat));
  const shown =
    read.length > 0 || newest === undefined
      ? (read.length > 0 ? read : channels)
          .map((chat) => (chat.current === null ? null : { ...chat.current, chats: [chat] }))
          .filter((current) => current !== null)
      : newest.profileId === recipient.profileId
        ? [{ sessionId: null, chats: [], conversationId: newest.id, openedAt: newest.createdAt }]
        : [];
  // The newest session on each conversation: the chats sharing one share its last message.
  const opened = R.pipe(
    shown,
    R.sortBy([(current) => current.openedAt.getTime(), "desc"]),
    R.uniqueBy((current) => current.conversationId),
  );
  const lastMessages = await deps.agentStore.getLastMessageTimes(
    tx,
    opened.map((current) => current.conversationId),
  );
  const candidates = opened.map(({ sessionId, chats, conversationId, openedAt }) => {
    const lastMessageAt = lastMessages.get(conversationId);
    return {
      sessionId,
      chats,
      conversationId,
      lastActiveMs: Math.max(openedAt.getTime(), lastMessageAt?.getTime() ?? 0),
      empty: lastMessageAt === undefined,
    };
  });
  const latest = R.firstBy(candidates, [R.prop("lastActiveMs"), "desc"]);
  return (now) => {
    if (latest && (latest.empty || now.getTime() - latest.lastActiveMs < deps.idleTimeoutMs)) {
      return {
        kind: "reuse",
        conversationId: latest.conversationId,
        sessionId: latest.sessionId,
        chats: latest.chats,
      };
    }
    return { kind: "rotate", chats: channels };
  };
}

/**
 * Hold the rows the destination was read from until the caller's transaction
 * commits; a change committed since raises `40001`. A rotation's sessions are held by
 * their move. The user's row comes before any session, as in every opener. On
 * `tab_closed` a tab the destination counted has closed since: the caller ends
 * its transaction having written nothing that matters, and decides again.
 */
export async function holdDestination(
  tx: Transaction,
  deps: DestinationDeps,
  recipient: Recipient,
  destination: Landing,
): Promise<"held" | "tab_closed"> {
  await match(destination)
    .with({ kind: "reuse" }, async ({ conversationId, sessionId }) => {
      if (sessionId === null) await deps.agentStore.lockNewestConversation(tx, recipient.userId);
      await deps.agentStore.lockConversation(tx, conversationId);
      if (sessionId !== null) await deps.transportStore.lockSession(tx, sessionId);
    })
    .with({ kind: "rotate" }, () => deps.agentStore.claimNewestConversation(tx, recipient.userId))
    .exhaustive();
  // No row records that a tab closed, so look again once the rows are held.
  return destination.chats.every((chat) => isOpen(deps, chat)) ? "held" : "tab_closed";
}

/** A closed tab shows nothing, whatever session its address still has. */
function isOpen(deps: DestinationDeps, chat: ReachableChannel): boolean {
  return !isTab(chat) || deps.isSomeoneThere(chat);
}

/** The conversation landed on, a rotation's opened here with its chats moved to it. */
export async function landingConversation(
  tx: Transaction,
  deps: DestinationDeps,
  recipient: Recipient,
  landing: Landing,
): Promise<string> {
  return match(landing)
    .with({ kind: "reuse" }, ({ conversationId }) => Promise.resolve(conversationId))
    .with({ kind: "rotate" }, async ({ chats }) => {
      const created = await deps.agentStore.createConversation(tx, {
        userId: recipient.userId,
        profileId: recipient.profileId,
        isPrivate: true,
      });
      await rotateSessions(deps, tx, { conversationId: created.id, channels: chats });
      return created.id;
    })
    .exhaustive();
}
