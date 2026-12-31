/**
 * The admission of a scheduled-task fire (design/scheduling.md → Fires →
 * Admission): the one place a fire leaves `owed`, called by the fire
 * function and by `cogmo schedules fires retry`. One transaction:
 *
 *   1. Lock the task's schedule `FOR UPDATE`, then read the fire. No task or no fire:
 *      `not_found`, nothing written.
 *   2. A fire past `owed` returns its committed verdict.
 *   3. Read the destination: every reachable chat, the conversation each is
 *      on, and when each was last active. A Web UI tab counts while it is
 *      open; with nothing but closed ones, the newest conversation does.
 *   4. Sample the clock, then decide, the first match winning: `expired`;
 *      `superseded` at or below the task's highest dispatched slot;
 *      `no_reachable_channel`; otherwise `dispatched`. Hold the rows a
 *      dispatch was decided on; if a tab it counted has closed since, end the
 *      transaction, nothing written but the no-op claim, and start again.
 *   5. Write: for a dispatch, the schedule's `last_dispatched_for`, the fire's
 *      claim, the rotation, the inbound and its owed `inbound/arrived`, in
 *      that order; for a skip, the fire alone.
 *
 * Every verdict is a committed fact a retry returns again. A database error
 * throws, for the caller's retry.
 */

import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { buildInboundArrivedEvent, buildScheduledTaskFireEvent } from "../../temporal/events.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import {
  type Destination,
  type DestinationDeps,
  holdDestination,
  type Landing,
  landingConversation,
  readDestination,
} from "../../transport/sessions/last-chat.js";
import type { TransportStore } from "../../transport/store/index.js";
import {
  type AgentStore,
  type FireTransition,
  MAX_MISSED_SLOTS,
  type ScheduledTask,
  type ScheduleFire,
  type ScheduleFireSkipReason,
} from "../store/index.js";

export interface AdmitScheduledFireDeps extends DestinationDeps {
  runInTx: Transactor;
  agentStore: DestinationDeps["agentStore"] &
    Pick<
      AgentStore,
      "lockScheduledTask" | "findFire" | "claimFire" | "skipFire" | "setLastDispatchedFor"
    >;
  transportStore: DestinationDeps["transportStore"] &
    Pick<TransportStore, "findInboundByIdempotencyKey" | "persistInbound">;
  owedEvents: Pick<OwedEventStore, "record">;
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
  | { kind: "skipped"; reason: ScheduleFireSkipReason }
  | { kind: "not_found" };

/** A tab a dispatch was decided on closed before its writes. */
const TAB_CLOSED = { kind: "tab_closed" } as const;

interface OwedFire {
  task: ScheduledTask;
  fire: Extract<ScheduleFire, { status: "owed" }>;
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

  let outcome: AdmissionVerdict | typeof TAB_CLOSED;
  do {
    outcome = await admitOnce(deps, args.taskId, scheduledFor);
  } while (outcome.kind === "tab_closed");
  return outcome;
}

/** One admission transaction. */
async function admitOnce(
  deps: AdmitScheduledFireDeps,
  taskId: string,
  scheduledFor: Date,
): Promise<AdmissionVerdict | typeof TAB_CLOSED> {
  return deps.runInTx(async (tx) => {
    const task = await deps.agentStore.lockScheduledTask(tx, taskId);
    if (task === undefined) return { kind: "not_found" };
    const fire = await deps.agentStore.findFire(tx, task.scheduleId, scheduledFor);
    if (fire === undefined) return { kind: "not_found" };
    // The inbound's key is the fire's own, whatever spelling of the slot the event carried.
    const eventId = buildScheduledTaskFireEvent({
      taskId: task.id,
      scheduledFor: fire.scheduledFor.toISOString(),
    }).id;
    if (fire.status !== "owed") return committedVerdict(tx, deps, fire, eventId);

    return resolveOwed(tx, deps, { task, fire, eventId });
  });
}

/** Steps 3 to 5 for an `owed` fire. */
async function resolveOwed(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  owed: OwedFire,
): Promise<AdmissionVerdict | typeof TAB_CLOSED> {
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
      if (held === "tab_closed") return TAB_CLOSED;
      return writeDispatch(tx, deps, { ...owed, now, ...dispatch });
    })
    .exhaustive();
}

/** Step 4, over what steps 1–3 read: the first match wins. */
function decide(
  fire: Extract<ScheduleFire, { status: "owed" }>,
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

/** Step 5 for a dispatch, in the design's order. */
async function writeDispatch(
  tx: Transaction,
  deps: AdmitScheduledFireDeps,
  args: OwedFire & { now: Date; destination: Landing },
): Promise<AdmissionVerdict> {
  const { task, fire } = args;
  // Above every slot dispatched so far: a lower one is superseded in step 4.
  await deps.agentStore.setLastDispatchedFor(tx, task.scheduleId, fire.scheduledFor);
  assertTransitioned(await deps.agentStore.claimFire(tx, fire.id, args.now), fire.id);

  const conversationId = await landingConversation(tx, deps, task, args.destination);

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
  fire: Exclude<ScheduleFire, { status: "owed" }>,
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
 * schedule's lock. A concurrent discard or sweep that commits after the snapshot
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
