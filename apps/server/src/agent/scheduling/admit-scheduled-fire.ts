/**
 * The admission of a scheduled-task fire (design/scheduling.md → Fires →
 * Admission): the one place a fire leaves `owed`, called by the fire
 * function and by `cogmo schedules fires retry`. One transaction:
 *
 *   1. Lock the task `FOR UPDATE`, then read the fire. No task or no fire:
 *      `not_found`, nothing written.
 *   2. A fire past `owed` returns its committed verdict.
 *   3. Read the destination: every reachable chat, the conversation each is
 *      on, and when each was last active. A Web UI tab counts while it is
 *      open; with nothing but closed ones, the newest conversation does.
 *   4. Sample the clock, then decide, the first match winning: `expired`;
 *      `superseded` at or below the task's highest dispatched slot;
 *      `no_reachable_channel`; otherwise `dispatched`. Hold a conversation
 *      the fire keeps as step 3 read it; if it was kept for a tab that has
 *      closed since, go back to step 3.
 *   5. Write: for a dispatch, the task's `last_dispatched_for`, the fire's
 *      claim, the rotation, the inbound and its owed `inbound/arrived`, in
 *      that order; for a skip, the fire alone.
 *
 * Every verdict is a committed fact a retry returns again. A database error
 * throws, for the caller's retry.
 */

import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { buildInboundArrivedEvent, buildScheduledTaskFireEvent } from "../../temporal/events.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { rotateSessions } from "../../transport/sessions/rotate-sessions.js";
import {
  hasReader,
  type ReachableChannel,
  type TransportStore,
} from "../../transport/store/index.js";
import {
  type AgentStore,
  type FireTransition,
  MAX_MISSED_SLOTS,
  type ScheduledTask,
  type ScheduledTaskFire,
  type ScheduledTaskFireSkipReason,
} from "../store/index.js";

export interface AdmitScheduledFireDeps {
  runInTx: Transactor;
  agentStore: Pick<
    AgentStore,
    | "lockScheduledTask"
    | "findFire"
    | "claimFire"
    | "skipFire"
    | "setLastDispatchedFor"
    | "getLastMessageTimes"
    | "findNewestPrivateConversation"
    | "claimNewestConversation"
    | "createConversation"
  >;
  transportStore: Pick<
    TransportStore,
    | "findReachableChannelsForUserProfile"
    | "findInboundByIdempotencyKey"
    | "lockSession"
    | "moveSession"
    | "persistInbound"
  >;
  owedEvents: Pick<OwedEventStore, "record">;
  /** Whether the Web UI tab at the address holds a live stream to this process. */
  isTabOpen: (platformAddress: string) => boolean;
  idleTimeoutMs: number;
  /** Wall clock: sampled after the lock wait and the reads, on every attempt. */
  clock: () => Date;
}

export interface AdmitScheduledFireArgs {
  taskId: string;
  /** The slot, ISO 8601 UTC, as the fire's event carries it. */
  scheduledFor: string;
}

export type AdmissionVerdict =
  | { kind: "dispatched"; conversationId: string; inboundId: string }
  | { kind: "skipped"; reason: ScheduledTaskFireSkipReason }
  | { kind: "not_found" };

/**
 * Where a dispatch lands. A `reuse` keeps the conversation `chat` is on or,
 * with every tab closed (`null`), the user's newest. A `rotate` opens a fresh
 * one and moves `channels` there, none when every tab is closed.
 */
type Destination =
  | {
      kind: "reuse";
      conversationId: string;
      chat: ({ sessionId: string } & Pick<ReachableChannel, "receive" | "platformAddress">) | null;
    }
  | { kind: "rotate"; channels: ReadonlyArray<ReachableChannel> }
  | { kind: "none" };

type Landing = Exclude<Destination, { kind: "none" }>;

interface OwedFire {
  task: ScheduledTask;
  fire: Extract<ScheduledTaskFire, { status: "owed" }>;
  /** The fire's own event id, which keys its inbound. */
  eventId: string;
}

/** What step 4 decides for an `owed` fire. */
type Decision =
  | { kind: "skip"; reason: "expired" | "superseded" | "no_reachable_channel" }
  | { kind: "dispatch"; destination: Landing };

export async function admitScheduledFire(
  deps: AdmitScheduledFireDeps,
  args: AdmitScheduledFireArgs,
): Promise<AdmissionVerdict> {
  const scheduledFor = new Date(args.scheduledFor);
  // The event's schema and the fire's row both carry an ISO 8601 instant.
  if (Number.isNaN(scheduledFor.getTime())) {
    throw new Error(`fire of task ${args.taskId}: slot ${args.scheduledFor} is no instant`);
  }

  return deps.runInTx(async (tx): Promise<AdmissionVerdict> => {
    const task = await deps.agentStore.lockScheduledTask(tx, args.taskId);
    if (task === undefined) return { kind: "not_found" };
    const fire = await deps.agentStore.findFire(tx, args.taskId, scheduledFor);
    if (fire === undefined) return { kind: "not_found" };
    // The inbound's key is the fire's own, whatever spelling of the slot the event carried.
    const eventId = buildScheduledTaskFireEvent({
      taskId: fire.taskId,
      scheduledFor: fire.scheduledFor.toISOString(),
    }).id;
    if (fire.status !== "owed") return committedVerdict(tx, deps, fire, eventId);

    return resolveOwed(tx, deps, { task, fire, eventId });
  });
}

/** Steps 3 to 5 for an `owed` fire, from step 3 again when the chat it chose has gone. */
async function resolveOwed(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  owed: OwedFire,
): Promise<AdmissionVerdict> {
  const { task, fire } = owed;
  const destination = await readDestination(tx, deps, task);
  const now = deps.clock();

  return match(decide(fire, task, destination(now), now))
    .with({ kind: "skip" }, async ({ reason }): Promise<AdmissionVerdict> => {
      const skipped = await deps.agentStore.skipFire(tx, fire.id, { reason, resolvedAt: now });
      assertTransitioned(skipped, fire.id);
      return { kind: "skipped", reason };
    })
    .with({ kind: "dispatch" }, async (dispatch) => {
      const held = await holdDestination(tx, deps, task, dispatch.destination);
      if (!held) return resolveOwed(tx, deps, owed);
      return writeDispatch(tx, deps, { ...owed, now, ...dispatch });
    })
    .exhaustive();
}

/**
 * Hold a conversation the fire keeps as step 3 read it, until the dispatch
 * commits: a change committed since raises `40001`. False when the chat is a
 * tab that has closed, which no row records. A rotation writes the rows it
 * was decided on itself.
 */
async function holdDestination(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  task: ScheduledTask,
  destination: Landing,
): Promise<boolean> {
  return match(destination)
    .with({ kind: "reuse", chat: null }, async ({ conversationId }) => {
      await deps.agentStore.claimNewestConversation(tx, { userId: task.userId, conversationId });
      return true;
    })
    .with({ kind: "reuse", chat: P.nonNullable }, async ({ chat }) => {
      await deps.transportStore.lockSession(tx, chat.sessionId);
      return isOpen(deps, chat);
    })
    .with({ kind: "rotate" }, () => Promise.resolve(true))
    .exhaustive();
}

/** A closed tab shows nothing, whatever session its address still has. */
function isOpen(
  deps: AdmitScheduledFireDeps,
  chat: Pick<ReachableChannel, "receive" | "platformAddress">,
): boolean {
  return chat.receive !== "all" || deps.isTabOpen(chat.platformAddress);
}

/** Step 4, over what steps 1–3 read: the first match wins. */
function decide(
  fire: Extract<ScheduledTaskFire, { status: "owed" }>,
  task: ScheduledTask,
  destination: Destination,
  now: Date,
): Decision {
  if (fire.expiresAt !== null && fire.expiresAt.getTime() <= now.getTime()) {
    return { kind: "skip", reason: "expired" };
  }
  const highest = task.lastDispatchedFor;
  if (highest !== null && highest.getTime() >= fire.scheduledFor.getTime()) {
    return { kind: "skip", reason: "superseded" };
  }
  return match(destination)
    .with({ kind: "none" }, (): Decision => ({ kind: "skip", reason: "no_reachable_channel" }))
    .with(
      { kind: "reuse" },
      { kind: "rotate" },
      (landing): Decision => ({ kind: "dispatch", destination: landing }),
    )
    .exhaustive();
}

/**
 * Step 3's reads, returning the destination as of a clock sampled after them:
 * the conversation of the chat active last, when that is inside the idle
 * timeout or the conversation is empty, moving nothing; otherwise every
 * chat in reach, rotated onto a fresh conversation. Active counts from the
 * later of the session's opening and the conversation's last message, as the
 * idle check on an inbound does (`transport/sessions/resolve-session.ts`).
 */
async function readDestination(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  task: ScheduledTask,
): Promise<(now: Date) => Destination> {
  const reachable = await deps.transportStore.findReachableChannelsForUserProfile(
    tx,
    task.userId,
    task.profileId,
  );
  if (reachable.length === 0) return () => ({ kind: "none" });
  const channels = reachable.filter((channel) => isOpen(deps, channel));
  const newest = reachable.some((channel) => channel.receive === "all")
    ? await deps.agentStore.findNewestPrivateConversation(tx, task.userId)
    : undefined;
  // With every tab closed and no other reader, the user next sees their newest
  // conversation, which `/chat` opens, unless that runs another profile.
  const read = channels.filter(hasReader);
  const shown =
    read.length > 0 || newest === undefined
      ? (read.length > 0 ? read : channels)
          .map(({ current, receive, platformAddress }) =>
            current === null
              ? null
              : {
                  chat: { sessionId: current.sessionId, receive, platformAddress },
                  conversationId: current.conversationId,
                  openedAt: current.openedAt,
                },
          )
          .filter((current) => current !== null)
      : newest.profileId === task.profileId
        ? [{ chat: null, conversationId: newest.id, openedAt: newest.createdAt }]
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
  const candidates = opened.map(({ chat, conversationId, openedAt }) => {
    const lastMessageAt = lastMessages.get(conversationId);
    return {
      chat,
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
        chat: latest.chat,
      };
    }
    return { kind: "rotate", channels };
  };
}

/** Step 5 for a dispatch, in the design's order. */
async function writeDispatch(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  args: OwedFire & { now: Date; destination: Landing },
): Promise<AdmissionVerdict> {
  const { task, fire } = args;
  // Above every slot dispatched so far: a lower one is superseded in step 4.
  await deps.agentStore.setLastDispatchedFor(tx, task.id, fire.scheduledFor);
  assertTransitioned(await deps.agentStore.claimFire(tx, fire.id, args.now), fire.id);

  const conversationId = await match(args.destination)
    .with({ kind: "reuse" }, ({ conversationId }) => Promise.resolve(conversationId))
    .with({ kind: "rotate" }, async ({ channels }) => {
      const created = await deps.agentStore.createConversation(tx, {
        userId: task.userId,
        profileId: task.profileId,
        isPrivate: true,
      });
      await rotateSessions(deps, tx, { conversationId: created.id, channels });
      return created.id;
    })
    .exhaustive();

  const slot = fire.scheduledFor.toISOString();
  const inbound = await deps.transportStore.persistInbound(tx, {
    source: "scheduled",
    idempotencyKey: args.eventId,
    conversationId,
    content: buildSyntheticInboundContent(slot, fire.missedSlots, task.prompt),
    platformTs: fire.scheduledFor,
  });
  const recorded = await deps.owedEvents.record(tx, [
    buildInboundArrivedEvent({ conversationId, inboundMessageId: inbound.id }),
  ]);
  for (const outcome of recorded) {
    match(outcome)
      .with({ kind: "owed" }, () => undefined)
      // The id derives from the inbound inserted just above, so nothing recorded it before.
      .with({ kind: "refused" }, ({ eventId }) => {
        throw new Error(`owed event ${eventId} refused before its inbound existed`);
      })
      .exhaustive();
  }
  return { kind: "dispatched", conversationId, inboundId: inbound.id };
}

/** Step 2: what an earlier admission, the sweep or the operator committed. */
async function committedVerdict(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  fire: Exclude<ScheduledTaskFire, { status: "owed" }>,
  eventId: string,
): Promise<AdmissionVerdict> {
  return match(fire)
    .with(
      { status: "skipped" },
      ({ skipReason }): AdmissionVerdict => ({
        kind: "skipped",
        reason: skipReason,
      }),
    )
    .with({ status: "dispatched" }, async (): Promise<AdmissionVerdict> => {
      const inbound = await deps.transportStore.findInboundByIdempotencyKey(tx, eventId);
      // The claim and the inbound commit in one transaction.
      if (inbound === undefined) throw new Error(`fire ${fire.id}: dispatched with no inbound`);
      return { kind: "dispatched", conversationId: inbound.conversationId, inboundId: inbound.id };
    })
    .exhaustive();
}

/**
 * A conditional write on a fire this transaction read as `owed`, under the
 * task's lock. A concurrent discard or sweep that commits after the snapshot
 * raises `40001` on the write, so matching no row is an invariant violation.
 */
function assertTransitioned(outcome: FireTransition, id: string): void {
  match(outcome)
    .with({ kind: "transitioned" }, () => undefined)
    .with({ kind: "stale" }, () => {
      throw new Error(`fire ${id}: read as owed, written as not`);
    })
    .exhaustive();
}

/**
 * The synthetic inbound's text: the slot, the earlier slots coalesced into
 * it when there are any ("at least" at the cap, where counting stopped), and
 * the task's prompt.
 */
export function buildSyntheticInboundContent(
  scheduledFor: string,
  missedSlots: number,
  prompt: string,
): string {
  const missed =
    missedSlots === 0
      ? ""
      : `; ${missedSlots >= MAX_MISSED_SLOTS ? "at least " : ""}${missedSlots} earlier slot${missedSlots === 1 ? "" : "s"} missed`;
  return `[Scheduled task — fire time was ${scheduledFor}${missed}]\n\n${prompt}`;
}
