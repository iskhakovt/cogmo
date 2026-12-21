/**
 * Routing a wake (design/turn-workflow.md → Routing a wake): the one consumer
 * of `inbound/ready`, deciding in one transaction behind the conversation
 * write whether the wake stays off the turn lane. The first row that matches
 * decides: a window wake a turn's interrupt request names answers that
 * request again, `interrupt`, whatever the turn's status now; a window wake
 * authorising no pending row is `none`; one that finds a turn held Defers its
 * rows to it, and under the `interrupt` busy policy a `user` trigger still
 * `pending` also records the request on a held `user` turn that carries none,
 * `interrupt`; otherwise `deferred`, or `notify_paused` when the turn is
 * paused with no request and the wake owes its sender a notice. One that
 * finds no turn held, and every settlement and lapse wake, records the owed
 * `turn/wake`, `forwarded`.
 * A settlement wake's authority and Consume are admission's.
 *
 * Every transition is guarded by the conversation write: routing, admission,
 * Complete and Fail each open with it, so two of them on one conversation run
 * in one serial order, the later failing `40001` and re-running on a snapshot
 * that holds the other's commit. Defer is also the conditional UPDATE on the
 * held turn's status, and appends only ids the turn doesn't hold, so a retry
 * that appends the same ids changes nothing. The request is the conditional
 * UPDATE on a held `user` turn with none, and a retry finds it by the wake id
 * first (`uq_turns_interrupt_wake`), so it never targets a newer turn. The
 * `turn/wake` is a keyed insert on its event id, so a retry records it once.
 */

import { err, ok, type Result } from "neverthrow";
import { isMatching, match, P } from "ts-pattern";
import type { z } from "zod";
import type { Transaction, Transactor } from "../../db/index.js";
import type { TurnBusyPolicySchema } from "../../env.js";
import { buildTurnWakeEvent, type InboundReadyData } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import { resultActivity } from "../../temporal/activity.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import { type NotifyTurnDeps, notifyPaused } from "../handle-message/notify-turn.js";
import type {
  ConversationNotFound,
  RouteWakeActivities,
  RouteWakeArgs,
  RouteWakeVerdict,
} from "../handle-message/turn-activities.js";
import type { LockedConversation, Turn, TurnStore } from "../store/turns.js";
import { owesUserNotice, type Wake, windowAuthority } from "./wake-authority.js";

/** `TURN_BUSY_POLICY`'s values (design/turn-batching.md → Busy policy). */
type TurnBusyPolicy = NonNullable<z.input<typeof TurnBusyPolicySchema>>;

export interface RouteWakeDeps {
  runInTx: Transactor;
  turnStore: Pick<
    TurnStore,
    | "lockConversationForTurn"
    | "listPendingInbound"
    | "findHeldTurn"
    | "findTurnByInterruptWake"
    | "deferToTurn"
    | "requestInterrupt"
    | "getInboundBatching"
  >;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  /** Whether a `user` window wake asks a held `user` turn to stop. */
  busyPolicy: TurnBusyPolicy;
}

interface Routed {
  verdict: RouteWakeVerdict;
  /** The `turn/wake` ids recorded before and refused, for the log line after the commit. */
  refused: ReturnType<typeof refusedOf>;
}

export async function routeWake(
  deps: RouteWakeDeps,
  args: RouteWakeArgs,
): Promise<Result<RouteWakeVerdict, ConversationNotFound>> {
  const { turnStore } = deps;
  const routed = await deps.runInTx(async (tx): Promise<Result<Routed, ConversationNotFound>> => {
    const locked = await turnStore.lockConversationForTurn(tx, args.conversationId);
    if (locked === undefined) return err({ kind: "conversation_not_found" });
    return match(args.wake)
      .returnType<Promise<Result<Routed, ConversationNotFound>>>()
      .with({ origin: "window" }, async (wake) =>
        ok(await routeWindow(tx, deps, locked, args, wake)),
      )
      .with({ origin: "settlement" }, { origin: "cooldown_lapse" }, async () =>
        ok(await forward(tx, deps, args)),
      )
      .exhaustive();
  });
  return routed.map(({ verdict, refused }) => {
    if (refused.length > 0) {
      logger.error(
        { conversationId: args.conversationId, wakeEventId: args.wakeEventId, refused },
        "route-wake: turn/wake recorded before and refused",
      );
    }
    match(verdict)
      // After the commit; the relay's own period covers a lost wake.
      .with({ kind: "forwarded" }, () => void deps.relay.wake())
      .with(
        { kind: "none" },
        { kind: "deferred" },
        { kind: "notify_paused" },
        { kind: "interrupt" },
        () => undefined,
      )
      .exhaustive();
    return verdict;
  });
}

/**
 * A window wake: the request it recorded, nothing to answer, a held turn to
 * Defer to and perhaps ask to stop, or the lane.
 */
async function routeWindow(
  tx: Transaction,
  deps: RouteWakeDeps,
  locked: LockedConversation,
  args: RouteWakeArgs,
  wake: Extract<Wake, { origin: "window" }>,
): Promise<Routed> {
  const requested = await deps.turnStore.findTurnByInterruptWake(tx, args.wakeEventId);
  if (requested !== undefined) return { verdict: interruptOf(requested), refused: [] };
  const authorised = await windowAuthority(tx, deps.turnStore, locked);
  if (authorised.length === 0) return { verdict: { kind: "none" }, refused: [] };
  const held = await deps.turnStore.findHeldTurn(tx, locked.conversationId);
  if (held === undefined) return forward(tx, deps, args);
  const interrupts = await asksToInterrupt(tx, deps, held, wake.triggerInboundId);
  const deferred = await deps.turnStore.deferToTurn(
    tx,
    locked,
    held.id,
    authorised.map((row) => row.id),
  );
  const turn = match(deferred)
    .returnType<Turn>()
    .with({ kind: "transitioned" }, ({ turn }) => turn)
    .with({ kind: "stale" }, { kind: "not_found" }, ({ kind }) => {
      // The conversation write holds the held turn open for the transaction.
      throw new Error(`route-wake: Defer to held turn ${held.id} read ${kind}`);
    })
    .exhaustive();
  if (!interrupts) return { verdict: await deferredVerdict(tx, deps, turn, wake), refused: [] };
  const request = await deps.turnStore.requestInterrupt(tx, locked, turn.id, args.wakeEventId);
  return match(request)
    .returnType<Routed>()
    .with({ kind: "transitioned" }, ({ turn: asked }) => ({
      verdict: interruptOf(asked),
      refused: [],
    }))
    .with({ kind: "stale" }, { kind: "not_found" }, ({ kind }) => {
      // The conversation write holds the turn as read: held, `user`, no request.
      throw new Error(`route-wake: interrupt request on held turn ${turn.id} read ${kind}`);
    })
    .exhaustive();
}

/** The answer to a request: the turn and its workflow id, which the signal goes to. */
function interruptOf(turn: Turn): RouteWakeVerdict {
  return { kind: "interrupt", turnId: turn.id, executionKey: turn.executionKey };
}

/**
 * Whether the wake asks `held` to stop: under `interrupt`, a `user` trigger
 * still `pending`, against a held `user` turn that carries no request. A
 * scheduled trigger, a window with none, a trigger another turn has claimed
 * and a scheduled turn route as under `queue`.
 */
async function asksToInterrupt(
  tx: Transaction,
  deps: RouteWakeDeps,
  held: Turn,
  triggerInboundId: string | null,
): Promise<boolean> {
  return match({
    policy: deps.busyPolicy,
    turnSource: held.batchSource,
    requested: held.interruptWakeId !== null,
    triggerInboundId,
  })
    .returnType<Promise<boolean>>()
    .with(
      { policy: "interrupt", turnSource: "user", requested: false, triggerInboundId: P.string },
      async ({ triggerInboundId: id }) =>
        isMatching(
          { source: "user", batchStatus: "pending" },
          await deps.turnStore.getInboundBatching(tx, id),
        ),
    )
    .with(
      { policy: "queue" },
      { turnSource: P.not("user") },
      { requested: true },
      { triggerInboundId: null },
      async () => false,
    )
    .exhaustive();
}

/**
 * What a Defer to `turn` answers: the pause notice at the generation read
 * under the conversation write for a paused turn with no request and a wake
 * that owes its sender one, else `deferred`. A recorded request ends the
 * pause at once, so it owes no notice.
 */
async function deferredVerdict(
  tx: Transaction,
  deps: RouteWakeDeps,
  turn: Turn,
  wake: Wake,
): Promise<RouteWakeVerdict> {
  const deferred: RouteWakeVerdict = { kind: "deferred", turnId: turn.id };
  return match(turn)
    .returnType<Promise<RouteWakeVerdict>>()
    .with({ status: "paused", interruptWakeId: P.string }, async () => deferred)
    .with({ status: "paused" }, async ({ id, pauses }) =>
      (await owesUserNotice(tx, deps.turnStore, wake))
        ? { kind: "notify_paused", turnId: id, generation: pauses }
        : deferred,
    )
    .with({ status: "open" }, async () => deferred)
    .with(
      { status: "completed" },
      { status: "interrupted" },
      { status: "failed" },
      ({ status }) => {
        throw new Error(`route-wake: Defer to turn ${turn.id} returned it ${status}`);
      },
    )
    .exhaustive();
}

/** Record the owed `turn/wake`, id `turn-wake-<inbound/ready id>`. */
async function forward(tx: Transaction, deps: RouteWakeDeps, args: RouteWakeArgs): Promise<Routed> {
  const event = buildTurnWakeEvent({
    id: args.wakeEventId,
    data: readyDataOf(args.conversationId, args.wake),
  });
  const recorded = await deps.owedEvents.record(tx, [event]);
  return { verdict: { kind: "forwarded" }, refused: refusedOf(recorded) };
}

/** The routed `inbound/ready`'s data, which the `turn/wake` builder reads. */
function readyDataOf(conversationId: string, wake: Wake): InboundReadyData {
  return match(wake)
    .returnType<InboundReadyData>()
    .with({ origin: "window" }, ({ triggerInboundId }) => ({
      conversationId,
      triggerInboundId,
      origin: "window",
    }))
    .with({ origin: "settlement" }, ({ turnId }) => ({
      conversationId,
      triggerInboundId: null,
      origin: "settlement",
      turnId,
    }))
    .with({ origin: "cooldown_lapse" }, () => ({
      conversationId,
      triggerInboundId: null,
      origin: "cooldown_lapse",
    }))
    .exhaustive();
}

/**
 * `routeWake` as an activity, a deleted conversation an outcome the workflow
 * logs, and the pause notice a `notify_paused` route owes.
 */
export function createRouteWakeActivities(
  deps: RouteWakeDeps & NotifyTurnDeps,
): RouteWakeActivities {
  return {
    routeWake: resultActivity((args: RouteWakeArgs) => routeWake(deps, args), {
      conversation_not_found: "outcome",
    }),
    notifyPaused: (args) => notifyPaused(deps, args),
  };
}
