/**
 * The boundary hold's activities (design/transport/sessions.md → Boundary
 * Hold): the timeout's fresh resolution the waiter and the janitor share, the
 * janitor's scan, and the prompt edit once a hold resolves.
 */

import type { AgentStore } from "../../agent/store/index.js";
import type { Transactor } from "../../db/index.js";
import { type ActivityOutcome, resultActivity } from "../../temporal/activity.js";
import type { BoundaryResolvedData } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { ChannelActionResult, ChannelActions } from "../channel-actions.js";
import type { TransportStore } from "../store/index.js";
import { type ResolveBoundaryError, resolveBoundary } from "./resolve-boundary.js";

/** A hold the timeout resolves: its row id and the channel it was opened on. */
export interface HoldRef {
  boundaryId: string;
  channelId: string;
}

export type ResolveAsFreshError = { kind: ResolveBoundaryError["code"] };

export interface BoundaryActivities {
  /** Resolve a hold as fresh with reason `waiter_timeout`; a hold already resolved is `boundary_not_found`. */
  resolveBoundaryAsFresh(
    hold: HoldRef,
  ): Promise<
    ActivityOutcome<{ conversationId: string; drainedInboundCount: number }, ResolveAsFreshError>
  >;
  /** Up to one batch of holds past their expiry by more than the grace period, oldest first. */
  listExpiredBoundaries(): Promise<HoldRef[]>;
  /**
   * Rewrite a resolved hold's prompt, through the channel that posted it, at
   * the address of the session the resolution bound. A session whose row is
   * gone went with its channel.
   */
  editBoundaryPrompt(
    event: BoundaryResolvedData,
  ): Promise<ChannelActionResult<"edit_boundary_prompt">>;
}

export interface BoundaryActivityDeps {
  runInTx: Transactor;
  transportStore: TransportStore;
  agentStore: AgentStore;
  owedEvents: OwedEventStore;
  relay: Pick<OwedEventRelay, "wake">;
  defaultProfileId: string;
  /** How long past `expires_at` the janitor leaves a hold to its waiter. */
  janitorGraceMs: number;
  channelActions: ChannelActions;
}

/** Holds one janitor tick resolves: bounds its scan result and its history well under the server's limits; the next tick takes the rest. */
const JANITOR_BATCH = 100;

const RESOLVE_ERRORS = {
  boundary_not_found: "outcome",
  identity_rejected: "outcome",
  conversation_not_found: "outcome",
  access_denied: "outcome",
} as const;

export function createBoundaryActivities(deps: BoundaryActivityDeps): BoundaryActivities {
  return {
    resolveBoundaryAsFresh: resultActivity(async ({ boundaryId, channelId }: HoldRef) => {
      const resolved = await resolveBoundary(
        {
          runInTx: deps.runInTx,
          transportStore: deps.transportStore,
          agentStore: deps.agentStore,
          owedEvents: deps.owedEvents,
          relay: deps.relay,
          channelId,
          defaultProfileId: deps.defaultProfileId,
        },
        { boundaryId, choice: { kind: "fresh" }, reason: "waiter_timeout" },
      );
      return resolved
        .map(({ conversationId, drainedInboundCount }) => ({ conversationId, drainedInboundCount }))
        .mapErr((error): ResolveAsFreshError => ({ kind: error.code }));
    }, RESOLVE_ERRORS),
    listExpiredBoundaries: async () => {
      const cutoff = new Date(Date.now() - deps.janitorGraceMs);
      const rows = await deps.runInTx((tx) =>
        deps.transportStore.listExpiredBoundaryPending(tx, cutoff, JANITOR_BATCH),
      );
      return rows.map(({ id, channelId }) => ({ boundaryId: id, channelId }));
    },
    editBoundaryPrompt: async (event) => {
      const session = await deps.runInTx((tx) =>
        deps.transportStore.getSession(tx, event.channelSessionId),
      );
      if (session === undefined) return { kind: "no_channel" };
      return deps.channelActions.perform(event.channelId, {
        kind: "edit_boundary_prompt",
        boundaryId: event.boundaryId,
        platformAddress: session.platformAddress,
        promptMessageId: event.promptMessageId,
        reason: event.reason,
      });
    },
  };
}
