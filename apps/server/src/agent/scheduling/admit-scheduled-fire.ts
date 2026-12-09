/**
 * The admission of a scheduled-task fire (design/scheduling.md → Fires →
 * Admission): the one place a fire leaves `owed`, called by the fire
 * function and by `cogmo schedules fires retry`. One transaction:
 *
 *   1. Lock the task `FOR UPDATE`, then read the fire. No task or no fire:
 *      `not_found`, nothing written.
 *   2. A fire past `owed` returns its committed verdict.
 *   3. Read the destination: the most recent private conversation, its
 *      active sessions, and every reachable channel.
 *   4. Sample the clock, then decide, the first match winning: `expired`;
 *      `superseded` at or below the task's highest dispatched slot (a
 *      `catchup_missed` task runs every slot and skips this check);
 *      `no_reachable_channel`; otherwise `dispatched`.
 *   5. Write: for a dispatch, the task's `last_dispatched_for`, the fire's
 *      claim, the rotation, the inbound and its owed `inbound/arrived`, in
 *      that order; for a skip, the fire alone.
 *
 * Every verdict is a committed fact a retry returns again. A database error
 * throws, for the caller's retry.
 */

import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { buildInboundArrivedEvent, buildScheduledTaskFireEvent } from "../../inngest/events.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { rotateSessions } from "../../transport/sessions/rotate-sessions.js";
import type { ReachableChannel, TransportStore } from "../../transport/store/index.js";
import type {
  AgentStore,
  FireTransition,
  ScheduledTask,
  ScheduledTaskFire,
  ScheduledTaskFireSkipReason,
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
    | "findMostRecentConversationForUserProfile"
    | "createConversation"
  >;
  transportStore: Pick<
    TransportStore,
    | "getActiveSessionsForConversation"
    | "findReachableChannelsForUserProfile"
    | "findInboundByIdempotencyKey"
    | "swapSession"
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
  | {
      kind: "dispatch";
      destination: Exclude<Destination, { kind: "none" }>;
      lastDispatchedFor: Date;
    };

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
  if (!task.catchupMissed && highest !== null && highest.getTime() >= fire.scheduledFor.getTime()) {
    return { kind: "skip", reason: "superseded" };
  }
  return match(destination)
    .with({ kind: "none" }, (): Decision => ({ kind: "skip", reason: "no_reachable_channel" }))
    .with(
      { kind: "reuse" },
      { kind: "rotate" },
      (landing): Decision => ({
        kind: "dispatch",
        destination: landing,
        lastDispatchedFor:
          highest !== null && highest.getTime() > fire.scheduledFor.getTime()
            ? highest
            : fire.scheduledFor,
      }),
    )
    .exhaustive();
}

/**
 * Step 3's reads, returning the destination as of a clock sampled after
 * them: the most recent private conversation when it has an active session
 * and is engaged (last message inside the idle timeout) or empty; otherwise
 * every reachable channel, rotated onto a fresh conversation.
 */
async function readDestination(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  task: ScheduledTask,
): Promise<(now: Date) => Destination> {
  const conversation = await deps.agentStore.findMostRecentConversationForUserProfile(
    tx,
    task.userId,
    task.profileId,
  );
  const sessions =
    conversation === undefined
      ? []
      : await deps.transportStore.getActiveSessionsForConversation(tx, conversation.id);
  const channels = await deps.transportStore.findReachableChannelsForUserProfile(
    tx,
    task.userId,
    task.profileId,
  );
  return (now) => {
    if (conversation !== undefined && sessions.length > 0) {
      const { lastMessageAt } = conversation;
      if (lastMessageAt === null || now.getTime() - lastMessageAt.getTime() < deps.idleTimeoutMs) {
        return { kind: "reuse", conversationId: conversation.id };
      }
    }
    return channels.length === 0 ? { kind: "none" } : { kind: "rotate", channels };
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
    lastDispatchedFor: Date;
  },
): Promise<AdmissionVerdict> {
  const { task, fire } = args;
  await deps.agentStore.setLastDispatchedFor(tx, task.id, args.lastDispatchedFor);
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
    content: buildSyntheticInboundContent(slot, task.prompt),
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

export function buildSyntheticInboundContent(scheduledFor: string, prompt: string): string {
  return `[Scheduled task — fire time was ${scheduledFor}]\n\n${prompt}`;
}
