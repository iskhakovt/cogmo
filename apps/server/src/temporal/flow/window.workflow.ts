/**
 * One debounce key's window (design/orchestration-temporal.md → Debounce
 * window). It fires its function once per burst with the burst's newest
 * event by order, and drops any arrival or cancel no newer than what it has
 * seen. An orderless window keeps no floor: its last arrival wins, and it
 * names each run by its chain's first run id and the fire's count.
 */

import {
  allHandlersFinished,
  condition,
  continueAsNew,
  proxyActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import type { FlowActivities } from "./activities.js";
import { arriveSignal, cancelSignal, windowStateQuery } from "./messages.js";
import type { WindowArgs, WindowArrival, WindowCarry, WindowState } from "./types.js";

const { startRun } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

interface Open {
  pending: WindowArrival;
  openedAt: number;
  deadline: number;
}

type Phase =
  | ({ status: "open" } & Open)
  | { status: "firing"; firedOrder: string; next: Open | null }
  | { status: "cancelled"; cancelOrder: string }
  | { status: "closing" };

export async function debounceWindowWorkflow(args: WindowArgs): Promise<{ fired: number }> {
  const carried = args.carried;
  let phase: Phase = carried ? { status: "open", ...carried } : { status: "closing" };
  /** The newest order the window has seen: arrivals and cancels at or below it are dropped. */
  let floor: string | null = carried?.floor ?? null;
  const ordered = args.orderless !== true;
  /** Fires across the chain, carried over continue-as-new: an orderless run's name. */
  let fires = carried?.fires ?? 0;
  let signals = 0;
  let fired = 0;

  setHandler(arriveSignal, (arrival) => {
    signals += 1;
    if (ordered) {
      if (floor !== null && arrival.order <= floor) return;
      floor = arrival.order;
    }
    const now = Date.now();
    const reopened: Open = { pending: arrival, openedAt: now, deadline: now + args.periodMs };
    phase = match(phase)
      .returnType<Phase>()
      .with({ status: "open" }, (open) => ({
        ...open,
        pending: arrival,
        deadline: reopened.deadline,
      }))
      .with({ status: "firing" }, (firing) => ({
        ...firing,
        next: firing.next
          ? { ...firing.next, pending: arrival, deadline: reopened.deadline }
          : reopened,
      }))
      .with({ status: P.union("cancelled", "closing") }, () => ({ status: "open", ...reopened }))
      .exhaustive();
  });

  setHandler(cancelSignal, ({ order }) => {
    signals += 1;
    phase = match(phase)
      .returnType<Phase>()
      .with({ status: "open" }, (open) => {
        if (order <= open.pending.order) return open;
        floor = order;
        return { status: "cancelled", cancelOrder: order };
      })
      .with({ status: P.union("firing", "cancelled", "closing") }, (unchanged) => unchanged)
      .exhaustive();
  });

  setHandler(windowStateQuery, () => ({
    ...match(phase)
      .returnType<WindowState>()
      .with({ status: "open" }, (open) => ({
        status: "open",
        newestOrder: open.pending.order,
        deadline: open.deadline,
      }))
      .with({ status: "firing" }, ({ firedOrder }) => ({ status: "firing", firedOrder }))
      .with({ status: "cancelled" }, ({ cancelOrder }) => ({ status: "cancelled", cancelOrder }))
      .with({ status: "closing" }, () => ({ status: "closing" }))
      .exhaustive(),
    ...(!ordered && { fires }),
  }));

  const wantsContinueAsNew = () =>
    signals >= args.caps.signalsPerRun || workflowInfo().continueAsNewSuggested;

  /** `phase` as the signal handlers last left it, past the compiler's narrowing. */
  const current = (): Phase => phase;
  const invariant = (status: string): never => {
    throw new Error(`window found ${status} where its loop can't be`);
  };

  async function fire(open: Open): Promise<void> {
    phase = { status: "firing", firedOrder: open.pending.order, next: null };
    const { functionId } = args;
    const { event } = open.pending;
    await startRun(
      ordered
        ? { functionId, event }
        : { functionId, event, runKey: `${workflowInfo().firstExecutionRunId}:${fires}` },
    );
    fired += 1;
    fires += 1;
    phase = match(current())
      .returnType<Phase>()
      .with({ status: "firing" }, ({ next }) =>
        next ? { status: "open", ...next } : { status: "closing" },
      )
      .with({ status: P.union("open", "cancelled", "closing") }, ({ status }) => invariant(status))
      .exhaustive();
  }

  /** Wait out the open window: fire when it is due, or return once an arrival or a cancel moved it. */
  async function advance(open: Open): Promise<void> {
    if (wantsContinueAsNew()) {
      await condition(allHandlersFinished);
      const carry: WindowCarry = {
        ...open,
        floor: floor ?? open.pending.order,
        ...(!ordered && { fires }),
      };
      await continueAsNew<typeof debounceWindowWorkflow>({ ...args, carried: carry });
    }
    const ceiling =
      args.timeoutMs === null ? Number.POSITIVE_INFINITY : open.openedAt + args.timeoutMs;
    const wait = Math.min(open.deadline, ceiling) - Date.now();
    if (wait <= 0) return fire(open);
    const seen = phase;
    await condition(() => phase !== seen || wantsContinueAsNew(), wait);
  }

  /** Whether the window has nothing left to fire; read after its signal handlers finish. */
  const settled = () =>
    match(current())
      .with({ status: P.union("cancelled", "closing") }, () => true)
      .with({ status: P.union("open", "firing") }, () => false)
      .exhaustive();

  for (;;) {
    const closed = await match(current())
      .returnType<Promise<boolean>>()
      .with({ status: "open" }, async (open) => {
        await advance(open);
        return false;
      })
      .with({ status: "firing" }, ({ status }) => invariant(status))
      .with({ status: P.union("cancelled", "closing") }, async () => {
        await condition(allHandlersFinished);
        return settled();
      })
      .exhaustive();
    if (closed) return { fired };
  }
}
