import type { Result } from "neverthrow";
import { logger } from "../../logger.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { buildBoundaryPendingEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import {
  type BoundaryChoice,
  type BoundaryResolved,
  type ResolveBoundaryError,
  resolveBoundary,
} from "../boundary/resolve-boundary.js";
import type { BoundaryResolvedReason } from "../boundary/resolved-reason.js";
import type {
  AppendBoundaryBufferOutcome,
  BoundaryPendingRow,
  BufferedInboundEntry,
  PriorClosedConversation,
} from "../store/index.js";
import type { TransportContext } from "./context.js";

/**
 * Boundary-hold UX surface — see `design/transport/sessions.md` →
 * "Boundary hold." Adapters use this to defer auto-rotation: when
 * `resolveSession` returns null, ask the user whether to resume the
 * previous conversation instead of silently starting fresh.
 */
export interface BoundaryNamespace {
  /**
   * Snapshot of the most-recently-closed prior conversation for this address,
   * gated on `minUserTurns`. Adapters call this after `resolveSession` returns
   * null to decide whether the rotation deserves a boundary-resume prompt.
   * Returns `null` when there's no prior, when the prior was a one-shot, or
   * when (rarely) the resolveSession safety-net didn't close the stale session.
   * `snippetMaxChars` caps the returned `firstUserSnippet`.
   */
  peek(
    platformAddress: string,
    minUserTurns: number,
    snippetMaxChars: number,
  ): Promise<PriorClosedConversation | null>;

  /** Is there a hold open on this chat right now? Used by the adapter to batch follow-up messages. */
  findActive(platformAddress: string): Promise<BoundaryPendingRow | null>;

  /**
   * Start a new hold: persist the boundary_pending row carrying the first
   * buffered inbound + the prompt message id, then emit
   * `conversation/boundary/pending` so the waiter starts ticking. The emit is
   * best effort: a failure is logged and the committed hold returned, which
   * the janitor resolves past its expiry and grace.
   * Returns the row id so the adapter can encode it into the inline-keyboard
   * `callback_data`.
   */
  start(params: {
    platformAddress: string;
    platformUserHandle: string;
    priorConversationId: string;
    promptMessageId: string;
    firstInbound: BufferedInboundEntry;
    timeoutMs: number;
  }): Promise<{ boundaryId: string }>;

  /**
   * Append a follow-up inbound to an open hold's buffer. `not_found` means the
   * hold has resolved and the inbound is still the caller's to deliver.
   */
  append(boundaryId: string, entry: BufferedInboundEntry): Promise<AppendBoundaryBufferOutcome>;

  /**
   * Resolve an open hold — drain its buffer, swap or create the session,
   * owe `inbound/arrived` per drained entry + `boundary/resolved`.
   * Idempotent. See `resolveBoundary` for semantics.
   */
  resolve(args: {
    boundaryId: string;
    choice: BoundaryChoice;
    reason: BoundaryResolvedReason;
  }): Promise<Result<BoundaryResolved, ResolveBoundaryError>>;
}

interface BoundaryDeps extends TransportContext {
  publisher: EventPublisher;
  owedEvents: OwedEventStore;
  relay: Pick<OwedEventRelay, "wake">;
  defaultProfileId: string;
}

export function createBoundary(deps: BoundaryDeps): BoundaryNamespace {
  const { channelId, runInTx, transportStore, agentStore, publisher, defaultProfileId } = deps;
  return {
    async peek(platformAddress, minUserTurns, snippetMaxChars) {
      const row = await runInTx((tx) =>
        transportStore.peekPriorClosedConversation(
          tx,
          channelId,
          platformAddress,
          minUserTurns,
          snippetMaxChars,
        ),
      );
      return row ?? null;
    },

    async findActive(platformAddress) {
      const row = await runInTx((tx) =>
        transportStore.getBoundaryPendingByAddress(tx, channelId, platformAddress),
      );
      return row ?? null;
    },

    async start(params) {
      // Wall-clock from the bot host, not the DB. Used by the
      // `boundary-janitor` cron to detect orphan rows; the waiter sleeps
      // on `event.data.timeoutMs` instead. Bot/DB clock skew can shift
      // janitor's "expired?" judgment by the skew amount — at single-host
      // Cogmo scale this is negligible. If the waiter is ever rewired to
      // read `expires_at`, switch this to `now() + interval` in SQL to
      // pin both clocks to the same source.
      const expiresAt = new Date(Date.now() + params.timeoutMs);
      const { id } = await runInTx((tx) =>
        transportStore.createBoundaryPending(tx, {
          channelId,
          platformAddress: params.platformAddress,
          platformUserHandle: params.platformUserHandle,
          priorConversationId: params.priorConversationId,
          promptMessageId: params.promptMessageId,
          bufferedInbounds: [params.firstInbound],
          expiresAt,
        }),
      );
      try {
        await publisher.send(
          buildBoundaryPendingEvent({
            boundaryId: id,
            channelId,
            timeoutMs: params.timeoutMs,
          }),
        );
      } catch (err) {
        // The hold is committed: the janitor resolves it past expiry and grace.
        logger.warn({ err, boundaryId: id }, "boundary: announcing the hold failed");
      }
      return { boundaryId: id };
    },

    async append(boundaryId, entry) {
      return runInTx((tx) => transportStore.appendBoundaryBuffer(tx, boundaryId, entry));
    },

    async resolve(args) {
      return resolveBoundary(
        {
          runInTx,
          transportStore,
          agentStore,
          owedEvents: deps.owedEvents,
          relay: deps.relay,
          channelId,
          defaultProfileId,
        },
        args,
      );
    },
  };
}
