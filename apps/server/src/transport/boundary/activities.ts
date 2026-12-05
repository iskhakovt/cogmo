/**
 * The boundary hold's activities (design/transport/sessions.md → Boundary
 * Hold): the timeout's fresh resolution the waiter and the janitor share, the
 * janitor's scan, and the prompt edit once a hold resolves.
 */

import type { AgentStore } from "../../agent/store/index.js";
import type { Transactor } from "../../db/index.js";
import type { EventPublisher } from "../../inngest/durable.js";
import type { BoundaryResolvedData } from "../../inngest/events.js";
import { type ActivityOutcome, resultActivity } from "../../temporal/activity.js";
import type { BoundaryPromptEdit, BoundaryPromptEditor } from "../adapter-module.js";
import type { TransportStore } from "../store/index.js";
import { type ResolveBoundaryError, resolveBoundary } from "./resolve-boundary.js";

/** A hold the timeout resolves: its row id and the channel it was opened on. */
export interface HoldRef {
  boundaryId: string;
  channelId: string;
}

/** The editor's verdict, or `no_editor` when no running channel with that id posts the prompt. */
export type BoundaryPromptEditOutcome = BoundaryPromptEdit | { edited: false; reason: "no_editor" };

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
  /** Rewrite a resolved hold's prompt on the channel that posted it. */
  editBoundaryPrompt(event: BoundaryResolvedData): Promise<BoundaryPromptEditOutcome>;
}

export interface BoundaryActivityDeps {
  runInTx: Transactor;
  transportStore: TransportStore;
  agentStore: AgentStore;
  publisher: EventPublisher;
  defaultProfileId: string;
  /** How long past `expires_at` the janitor leaves a hold to its waiter. */
  janitorGraceMs: number;
  /** Each running channel's prompt editor, by channel id. */
  promptEditors: ReadonlyMap<string, BoundaryPromptEditor>;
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
          inngest: deps.publisher,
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
      const edit = deps.promptEditors.get(event.channelId);
      return edit === undefined ? { edited: false, reason: "no_editor" } : edit(event);
    },
  };
}
