/**
 * The admission of a scheduled-task fire (design/scheduling.md → Fires →
 * Admission): the one place a fire leaves `owed`, called by the fire
 * function and by `cogmo schedules fires retry`. One transaction:
 *
 *   1. Lock the task `FOR UPDATE`, then read the fire. No task or no fire:
 *      `not_found`, nothing written.
 *   2. A fire past `owed` returns its committed verdict.
 *   3. Read the destination: every reachable channel, the conversation each
 *      is on, and when each was last active.
 *   4. Sample the clock, then decide, the first match winning: `expired`;
 *      `superseded` at or below the task's highest dispatched slot;
 *      `no_reachable_channel`; otherwise `dispatched`.
 *   5. Write: for a dispatch, the task's `last_dispatched_for`, the fire's
 *      claim, the rotation, the inbound and its owed `inbound/arrived`, in
 *      that order; for a skip, the fire alone.
 *
 * Every verdict is a committed fact a retry returns again. A database error
 * throws, for the caller's retry.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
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
    | "getConversation"
    | "getLastMessageTime"
    | "createConversation"
  >;
  transportStore: Pick<
    TransportStore,
    | "resolveSession"
    | "findReachableChannelsForUserProfile"
    | "findInboundByIdempotencyKey"
    | "moveSession"
    | "persistInbound"
  >;
  owedEvents: Pick<OwedEventStore, "record">;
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

/** Where a dispatch lands. */
type Destination =
  | { kind: "reuse"; conversationId: string }
  | { kind: "rotate"; channels: ReadonlyArray<ReachableChannel> }
  | { kind: "none" };

/** What step 4 decides for an `owed` fire. */
type Decision =
  | { kind: "skip"; reason: "expired" | "superseded" | "no_reachable_channel" }
  | { kind: "dispatch"; destination: Exclude<Destination, { kind: "none" }> };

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

    const destination = await readDestination(tx, deps, task);
    const now = deps.clock();
    const decision = decide(fire, task, destination(now), now);

    return match(decision)
      .with({ kind: "skip" }, async ({ reason }): Promise<AdmissionVerdict> => {
        const skipped = await deps.agentStore.skipFire(tx, fire.id, { reason, resolvedAt: now });
        assertTransitioned(skipped, fire.id);
        return { kind: "skipped", reason };
      })
      .with({ kind: "dispatch" }, (dispatch) =>
        writeDispatch(tx, deps, { task, fire, eventId, now, ...dispatch }),
      )
      .exhaustive();
  });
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

/** A reachable chat on a private conversation, and when its user was last active there. */
interface AttendedChat {
  conversationId: string;
  /** The later of the session's opening and the conversation's last message, as `resolveSession` measures quiet. */
  lastActiveAt: Date;
  /** No message yet. */
  empty: boolean;
}

/**
 * Step 3's reads, returning the destination as of a clock sampled after them:
 * the conversation of the chat active last, when that is inside the idle
 * timeout or the conversation is empty, moving nothing; otherwise every
 * reachable channel, rotated onto a fresh conversation.
 */
async function readDestination(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  task: ScheduledTask,
): Promise<(now: Date) => Destination> {
  const channels = await deps.transportStore.findReachableChannelsForUserProfile(
    tx,
    task.userId,
    task.profileId,
  );
  const chats: AttendedChat[] = [];
  for (const channel of channels.filter(hasReader)) {
    const chat = await readAttendedChat(tx, deps, channel);
    if (chat !== null) chats.push(chat);
  }
  const latest = R.firstBy(chats, [(chat) => chat.lastActiveAt.getTime(), "desc"]);
  return (now) => {
    if (
      latest !== undefined &&
      (latest.empty || now.getTime() - latest.lastActiveAt.getTime() < deps.idleTimeoutMs)
    ) {
      return { kind: "reuse", conversationId: latest.conversationId };
    }
    return channels.length === 0 ? { kind: "none" } : { kind: "rotate", channels };
  };
}

/** Null for a chat with no active session, and for one on a group's conversation, where a broadcast is refused. */
async function readAttendedChat(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  channel: ReachableChannel,
): Promise<AttendedChat | null> {
  const session = await deps.transportStore.resolveSession(
    tx,
    channel.channelId,
    channel.platformAddress,
  );
  if (!session) return null;
  const { conversationId, openedAt } = session;
  const conversation = await deps.agentStore.getConversation(tx, conversationId);
  if (conversation?.isPrivate !== true) return null;
  const lastMessageAt = await deps.agentStore.getLastMessageTime(tx, conversationId);
  return {
    conversationId,
    lastActiveAt:
      lastMessageAt !== undefined && lastMessageAt > openedAt ? lastMessageAt : openedAt,
    empty: lastMessageAt === undefined,
  };
}

/** Step 5 for a dispatch, in the design's order. */
async function writeDispatch(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  args: {
    task: ScheduledTask;
    fire: Extract<ScheduledTaskFire, { status: "owed" }>;
    eventId: string;
    now: Date;
    destination: Exclude<Destination, { kind: "none" }>;
  },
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
