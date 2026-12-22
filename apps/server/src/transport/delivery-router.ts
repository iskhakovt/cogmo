import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import type { StreamEvent } from "../llm/types.js";
import { logger } from "../logger.js";
import { describeError } from "../util/describe-error.js";
import { loggableError } from "../util/loggable-error.js";
import type {
  OutboundDocument,
  OutboundImage,
  OutboundVoice,
  RenderedMessage,
} from "./adapter-module.js";
import {
  type AppendStream,
  type ClosedStream,
  createFencedStreams,
  type IterationStream,
  type StreamClosed,
  type StreamEnding,
} from "./fenced-streams.js";
import { isReplyContent } from "./reply-content.js";
import type { Session, TransportStore } from "./store/index.js";
import {
  type Adapter,
  type DeliveryContext,
  isStreamingAdapter,
  type StreamHandle,
  type StreamingAdapter,
  type StreamOpts,
} from "./types.js";

/**
 * How a turn's primary target sessions are picked. `reply` is source routing:
 * the sessions that sent the turn's inbounds. `broadcast` is every reachable
 * session on the conversation, for a scheduled turn or a pipeline stage,
 * whose inbound has no originating session. Both apply the `receive:"all"`
 * overlay for private conversations.
 */
export type TurnRouting =
  | { kind: "reply" /** The turn's inbound rows. */; inboundIds: ReadonlyArray<string> }
  | { kind: "broadcast" };

/** Routing context for target resolution — passed from the orchestrator. */
export interface RoutingContext {
  conversationId: string;
  /**
   * The stream the turn's pushes share in this process, which each adapter
   * keys its handle by: the turn workflow's `execution_key`, or the bare run
   * id for the Inngest turn and a pipeline stage.
   */
  streamKey: string;
  isPrivate: boolean;
  routing: TurnRouting;
  /**
   * Profile-derived streaming presentation knobs forwarded to every active
   * `StreamingAdapter.openStream` call for this turn. Optional only because
   * the off-path `notifyConversation` surface has no profile in scope.
   */
  streamOpts?: StreamOpts;
}

/** What a reply's targets are resolved from: the turn's routing, without its stream. */
export type ReplyRouting = Pick<RoutingContext, "conversationId" | "isPrivate" | "routing">;

/** A session the turn's reply goes to, and what its adapter can take besides a stream. */
export interface ReplyTarget {
  sessionId: string;
  /** The adapter has `sendVoice`. */
  voice: boolean;
  /** The adapter has a batch `deliver`, the only way media reach a session after its stream. */
  batch: boolean;
}

/** One part of a reply, sent to one session. */
export type SessionOutbound =
  | {
      kind: "text";
      content: string;
      images?: readonly OutboundImage[];
      documents?: readonly OutboundDocument[];
    }
  | { kind: "voice"; audio: OutboundVoice };

/** The session can't take the part: it is gone or closed, its adapter isn't running, or the adapter lacks the capability. */
export interface SessionRefused {
  kind: "refused";
}

/** A text part with no attachment whose text renders to nothing on the session's channel. */
export interface NothingToSend {
  kind: "nothing_to_send";
}

/** Why `sendToSession` sent nothing. */
export type SendRefusal = SessionRefused | NothingToSend;

/** Whether a stream carried the reply to one of its sessions. */
export interface StreamCoverage {
  sessionId: string;
  /**
   * The session's handle received content in this process, and replaced no
   * earlier handle of the run: positive evidence the session saw the reply as
   * it streamed. A handle opened after the iterations ran elsewhere, or after
   * an earlier one failed, carries nothing.
   */
  carried: boolean;
  /** The generated media the session's stream delivered, as its handle reports them. */
  mediaSent: ReadonlyArray<string>;
}

/** A stream target a fan-out could not reach. */
export interface StreamFailure {
  sessionId: string;
  reason: string;
}

/** The stream targets a fan-out could not reach, each with its reason. */
export interface StreamDeliveryError {
  readonly failures: ReadonlyArray<StreamFailure>;
}

/**
 * Handle to an in-progress delivery — fans out to both streaming and batch targets.
 *
 * The orchestrator calls push() during streaming, finish()/abort() at the end,
 * and deliverBatch() after persisting the final message.
 *
 * `push`, `finish` and `abort` reach every stream target, concurrently,
 * whichever of them fail; they err with every target that failed.
 */
export interface DeliveryHandle {
  push(event: StreamEvent): Promise<Result<void, StreamDeliveryError>>;
  finish(): Promise<Result<void, StreamDeliveryError>>;
  abort(error: string): Promise<Result<void, StreamDeliveryError>>;
  /** The sessions this delivery streams to, with what each stream carried. */
  streamCoverage(): ReadonlyArray<StreamCoverage>;
  /**
   * Whether this delivery has any non-streaming targets.
   *
   * Lets callers skip expensive pre-delivery work (e.g., S3 downloads for
   * outbound images) when all sessions use streaming adapters that already
   * handled delivery mid-loop. Pure-Telegram setups return false.
   */
  hasBatchTargets(): boolean;
  /**
   * Deliver final content to batch (non-streaming) adapters after persist,
   * as the persisted message `context` names, or as a notice with none.
   * No-op for sessions handled by streaming adapters — those receive content
   * via `push` events during the loop.
   */
  deliverBatch(
    content: string,
    context: DeliveryContext | null,
    images?: readonly OutboundImage[],
    documents?: readonly OutboundDocument[],
  ): Promise<void>;
  /**
   * Deliver the reply to sessions whose stream failed at finish, through
   * their adapter's batch `deliver`, after persist. Such a stream may have
   * shown nothing (append-only mode writes only at chunk boundaries and at
   * finish) or a cut-short preview. Media went out mid-stream, so only the
   * text goes. A session whose adapter has no `deliver` is skipped. Rejects
   * once every session has been tried, if any delivery failed.
   */
  deliverUnstreamed(sessionIds: ReadonlyArray<string>, content: string): Promise<void>;
  /**
   * Whether any active routing target supports voice delivery. Lets the
   * orchestrator skip TTS work entirely when no session can render voice
   * (e.g., Direct CLI conversations, future text-only adapters).
   */
  canDeliverVoice(): boolean;
}

/**
 * Unified delivery for both streaming and batch.
 *
 * prepare() resolves source routing targets, partitions by adapter type,
 * opens stream handles for StreamingAdapters, and returns a DeliveryHandle.
 *
 * notifyConversation() is the off-path notification surface — used by the
 * orchestrator's `onFailure` handler (and future recovery paths) to send a
 * one-shot text to every active session on a conversation. Bypasses source
 * routing entirely because there's no in-flight turn whose inbound cursor
 * we could anchor against; we just need to reach the user.
 */
export interface DeliveryRouter {
  /** An unfenced handle for one caller's pushes; a turn's preparation takes `silentDelivery` in its place. */
  prepare(ctx: RoutingContext): Promise<DeliveryHandle>;
  /**
   * The process's stream for `ctx.streamKey`, fenced to one iteration and
   * lease (`fenced-streams.ts`); `stream_closed` once the key is closing.
   *
   * @public `llmIteration` streams the model's text through it.
   */
  prepareIteration(
    ctx: RoutingContext,
    at: { iteration: number; lease: number },
  ): Promise<Result<IterationStream, StreamClosed>>;
  /**
   * The process's stream for `ctx.streamKey`, for what follows a sealed
   * iteration; `stream_closed` once the key is closing.
   *
   * @public `completeIteration` and `degradedReply` push tool cards, the
   * truncation notice and the apology through it.
   */
  prepareAppend(ctx: RoutingContext): Promise<Result<AppendStream, StreamClosed>>;
  /**
   * Take the progress hints of the key's handles, such as a typing indicator,
   * off their chats until an iteration push at `belowLease` or above. The key
   * stays open and what it has shown stays; a push at a smaller lease, an
   * append and a handle opened meanwhile leave the hints off. Takes effect
   * when called, waiting for no push in flight and no platform. A repeat does
   * nothing, nor does a call after such a push or on a closing key.
   */
  quietStream(streamKey: string, belowLease: number): void;
  /**
   * End every handle the key holds and close the key, reporting each
   * session's stream. A repeat or concurrent close returns a copy of the
   * first close's report.
   *
   * @public `finishStream` ends the turn's stream and decides coverage with it.
   */
  closeStream(streamKey: string, ending: StreamEnding): Promise<ClosedStream>;
  notifyConversation(conversationId: string, text: string): Promise<void>;
  /** The sessions `prepare` would reach for this routing, each with its voice capability. */
  resolveReplyTargets(ctx: ReplyRouting): Promise<ReadonlyArray<ReplyTarget>>;
  /**
   * Send one part to one session through its adapter's batch `deliver` or
   * `sendVoice`, as part of the persisted message `context` names, or as a
   * notice with none; `nothing_to_send` for a text part that would reach the
   * chat empty. An adapter failure rejects, for the caller's retry.
   */
  sendToSession(
    sessionId: string,
    outbound: SessionOutbound,
    context: DeliveryContext | null,
  ): Promise<Result<void, SendRefusal>>;
}

export interface AdapterEntry {
  adapter: Adapter | StreamingAdapter;
  renderOutput?: ((markdown: string) => RenderedMessage) | undefined;
}

export interface DeliveryRouterDeps {
  runInTx: Transactor;
  adapters: Map<string, AdapterEntry>;
  transportStore: TransportStore;
}

/**
 * Create a delivery router that resolves routing targets via source routing
 * and partitions them into streaming (real-time) and batch (after persist) paths.
 */
export function createDeliveryRouter(deps: DeliveryRouterDeps): DeliveryRouter {
  const { runInTx, adapters, transportStore } = deps;
  /**
   * What each run's streams carried in this process, by session. A run's
   * invocations reuse the adapter's handle, so this outlives the
   * `DeliveryHandle` each one prepares; the least recently prepared run
   * goes first past {@link MAX_CARRIED_RUNS}.
   */
  const carriedByRun = new Map<string, Map<string, StreamCarried>>();

  function carriedFor(streamKey: string): Map<string, StreamCarried> {
    const carried = carriedByRun.get(streamKey) ?? new Map<string, StreamCarried>();
    carriedByRun.delete(streamKey);
    carriedByRun.set(streamKey, carried);
    for (const oldest of carriedByRun.keys()) {
      if (carriedByRun.size <= MAX_CARRIED_RUNS) break;
      carriedByRun.delete(oldest);
    }
    return carried;
  }

  /** The routing's sessions: its primary sessions and the receive-all overlay, deduplicated. */
  async function resolveSessions(ctx: ReplyRouting): Promise<ReadonlyArray<Session>> {
    if (ctx.routing.kind === "broadcast" && !ctx.isPrivate) {
      // Broadcast routing fans out to every reachable session on the
      // conversation. On a group thread that would leak proactive
      // context into unrelated chats. Scheduled fires only target
      // private conversations; any other broadcast caller is a bug.
      throw new Error("broadcast routing is not allowed on non-private conversations");
    }

    const { primarySessions, receiveAllSessions } = await runInTx(async (tx) => {
      const primary = await match(ctx.routing)
        .with({ kind: "broadcast" }, () =>
          transportStore.getActiveSessionsForConversation(tx, ctx.conversationId),
        )
        .with({ kind: "reply" }, ({ inboundIds }) =>
          transportStore.getSourceSessions(tx, {
            conversationId: ctx.conversationId,
            inboundIds,
          }),
        )
        .exhaustive();
      // Receive-all overlay only applies to private conversations.
      const receiveAll = ctx.isPrivate
        ? await transportStore.getReceiveAllSessions(tx, ctx.conversationId)
        : [];
      return { primarySessions: primary, receiveAllSessions: receiveAll };
    });

    // Merge + dedup by session ID
    const sessionMap = new Map(primarySessions.map((s) => [s.id, s]));
    for (const s of receiveAllSessions) {
      sessionMap.set(s.id, s);
    }
    const sessions = [...sessionMap.values()];

    if (sessions.length === 0) {
      logger.warn({ conversationId: ctx.conversationId }, "no routing targets found");
    }
    return sessions;
  }

  const fenced = createFencedStreams({
    adapters,
    resolveSessions,
    callDeadlineMs: STREAM_CALL_DEADLINE_MS,
  });

  return {
    prepareIteration: fenced.prepareIteration,
    prepareAppend: fenced.prepareAppend,
    quietStream: fenced.quietStream,
    closeStream: fenced.closeStream,

    async prepare(ctx: RoutingContext): Promise<DeliveryHandle> {
      const sessions = await resolveSessions(ctx);
      const carried = carriedFor(ctx.streamKey);

      const streamTargets: StreamTarget[] = [];
      const batchTargets: Array<{
        platformAddress: string;
        adapter: Adapter;
        renderOutput?: ((markdown: string) => RenderedMessage) | undefined;
      }> = [];
      // Whether any target's adapter implements `sendVoice`, streaming or batch.
      let voiceCapable = false;

      for (const session of sessions) {
        const entry = adapters.get(session.channelId);
        if (!entry) continue;

        if (isStreamingAdapter(entry.adapter)) {
          const handle = await entry.adapter.openStream(
            session.platformAddress,
            ctx.streamKey,
            ctx.streamOpts,
          );
          streamTargets.push({
            sessionId: session.id,
            platformAddress: session.platformAddress,
            entry,
            handle,
          });
          const prior = carried.get(session.id);
          if (prior === undefined || prior.handle !== handle) {
            carried.set(session.id, { handle, content: false, replaced: prior !== undefined });
          }
        } else {
          batchTargets.push({
            platformAddress: session.platformAddress,
            adapter: entry.adapter,
            renderOutput: entry.renderOutput,
          });
        }
        if (entry.adapter.sendVoice !== undefined) voiceCapable = true;
      }

      // (notifyConversation is defined below at the router level — it doesn't
      // share session state with prepare(), since failure notification can
      // arrive long after the turn that triggered it.)
      return {
        async push(event) {
          const pushed = await fanOut(streamTargets, (handle) => handle.push(event));
          if (isReplyContent(event)) {
            const failed = pushed.match(
              (): ReadonlyArray<string> => [],
              ({ failures }) => failures.map((failure) => failure.sessionId),
            );
            for (const { sessionId } of streamTargets) {
              const stream = carried.get(sessionId);
              if (stream !== undefined && !failed.includes(sessionId)) stream.content = true;
            }
          }
          return pushed;
        },
        finish: () => fanOut(streamTargets, (handle) => handle.finish()),
        abort: (error) => fanOut(streamTargets, (handle) => handle.abort(error)),
        streamCoverage: () =>
          streamTargets.map(({ sessionId, handle }) => {
            const stream = carried.get(sessionId);
            return {
              sessionId,
              carried: stream === undefined ? false : stream.content && !stream.replaced,
              mediaSent: handle.sentMedia(),
            };
          }),
        async deliverUnstreamed(sessionIds, content): Promise<void> {
          const targets = streamTargets.filter((target) => sessionIds.includes(target.sessionId));
          const settled = await Promise.allSettled(
            targets.map(async ({ sessionId, platformAddress, entry }) => {
              if (!hasDeliver(entry.adapter)) {
                logger.warn({ sessionId }, "deliverUnstreamed: adapter has no batch deliver");
                return;
              }
              await entry.adapter.deliver(
                platformAddress,
                entry.renderOutput ? entry.renderOutput(content) : content,
              );
            }),
          );
          const rejected = settled.flatMap((outcome) =>
            outcome.status === "rejected" ? [outcome.reason] : [],
          );
          if (rejected.length === 1) throw rejected[0];
          if (rejected.length > 1) throw new AggregateError(rejected, "deliverUnstreamed failed");
        },
        hasBatchTargets(): boolean {
          return batchTargets.length > 0;
        },
        async deliverBatch(content, context, images, documents): Promise<void> {
          for (const { platformAddress, adapter, renderOutput } of batchTargets) {
            const rendered = renderReply(renderOutput, content, images, documents);
            await (context === null
              ? adapter.deliver(platformAddress, rendered)
              : adapter.deliver(platformAddress, rendered, context));
          }
        },
        canDeliverVoice(): boolean {
          return voiceCapable;
        },
      };
    },

    async resolveReplyTargets(ctx: ReplyRouting): Promise<ReadonlyArray<ReplyTarget>> {
      const sessions = await resolveSessions(ctx);
      return sessions.flatMap((session) => {
        const entry = adapters.get(session.channelId);
        return entry === undefined
          ? []
          : [
              {
                sessionId: session.id,
                voice: entry.adapter.sendVoice !== undefined,
                batch: hasDeliver(entry.adapter),
              },
            ];
      });
    },

    async sendToSession(
      sessionId: string,
      outbound: SessionOutbound,
      context: DeliveryContext | null,
    ): Promise<Result<void, SendRefusal>> {
      const found = await runInTx((tx) => transportStore.getSession(tx, sessionId));
      // A session closed since the reply was planned (`/new`, `/end`) gets nothing.
      const session = match(found)
        .with({ status: "active" }, (active) => active)
        .with(P.union(undefined, { status: "closed" }), () => undefined)
        .exhaustive();
      const entry = session === undefined ? undefined : adapters.get(session.channelId);
      if (session === undefined || entry === undefined) return err({ kind: "refused" });
      const { adapter, renderOutput } = entry;
      return match(outbound)
        .returnType<Promise<Result<void, SendRefusal>>>()
        .with({ kind: "text" }, async ({ content, images, documents }) => {
          if (!hasDeliver(adapter)) return err({ kind: "refused" });
          const rendered = renderReply(renderOutput, content, images, documents);
          if (rendersToNothing(rendered)) return err({ kind: "nothing_to_send" });
          await (context === null
            ? adapter.deliver(session.platformAddress, rendered)
            : adapter.deliver(session.platformAddress, rendered, context));
          return ok(undefined);
        })
        .with({ kind: "voice" }, async ({ audio }) => {
          if (adapter.sendVoice === undefined) return err({ kind: "refused" });
          await (context === null
            ? adapter.sendVoice(session.platformAddress, audio)
            : adapter.sendVoice(session.platformAddress, audio, context));
          return ok(undefined);
        })
        .exhaustive();
    },

    async notifyConversation(conversationId: string, text: string): Promise<void> {
      const sessions = await runInTx((tx) =>
        transportStore.getActiveSessionsForConversation(tx, conversationId),
      );
      if (sessions.length === 0) {
        logger.warn({ conversationId }, "notifyConversation: no active sessions");
        return;
      }
      for (const session of sessions) {
        const entry = adapters.get(session.channelId);
        if (!entry) continue;
        const adapter = entry.adapter;
        if (!hasDeliver(adapter)) {
          // Pure StreamingAdapter — would need an open stream to push a status,
          // but no turn is in flight here. Skip. (Telegram implements both
          // Adapter and StreamingAdapter so the production hot path is fine.)
          continue;
        }
        const rendered: RenderedMessage | string = entry.renderOutput
          ? entry.renderOutput(text)
          : text;
        try {
          await adapter.deliver(session.platformAddress, rendered);
        } catch (err) {
          logger.error(
            { err: loggableError(err), conversationId, channelId: session.channelId },
            "notifyConversation: deliver failed",
          );
        }
      }
    },
  };
}

/**
 * Push `event`, throwing when a target failed. It runs inside a step, where a
 * throw is how a failure reaches Inngest: it
 * fails the step, and the step's retry reopens the streams. The failed handle
 * has left its adapter, so the retry streams into a fresh one.
 */
export async function pushOrThrow(delivery: DeliveryHandle, event: StreamEvent): Promise<void> {
  const pushed = await delivery.push(event);
  if (pushed.isErr()) {
    const reasons = pushed.error.failures.map((f) => f.reason).join("; ");
    throw new Error(`stream delivery failed: ${reasons}`);
  }
}

/**
 * How long one adapter call on a fenced stream may take before its handle is
 * quarantined. It bounds each call, not an operation: a prepare opens its
 * sessions one after another, and a push sends a handle the take-back it owes
 * before the push, so one operation can take a multiple of it. Above
 * Telegram's longest wait between two writes (30 s, `MAX_WAIT_MS` in its
 * stream state) with room for the write after it, and below the shortest
 * budget of an activity that streams (`completeIteration`, 1 min), so one hung
 * call frees the key within one attempt.
 */
const STREAM_CALL_DEADLINE_MS = 45_000;

/** The runs whose stream coverage a router keeps. */
const MAX_CARRIED_RUNS = 256;

/** One session's stream in a run: the handle it holds now, and what that handle received. */
interface StreamCarried {
  handle: StreamHandle;
  content: boolean;
  /** The handle replaced an earlier one, which may hold part of the reply. */
  replaced: boolean;
}

/** An open stream, and the session and adapter it delivers to. */
interface StreamTarget {
  sessionId: string;
  platformAddress: string;
  entry: AdapterEntry;
  handle: StreamHandle;
}

/**
 * Call every handle at once and collect the failures. A handle that rejects
 * rather than returning its failure counts as failed all the same.
 */
async function fanOut(
  targets: ReadonlyArray<StreamTarget>,
  call: (handle: StreamHandle) => Promise<Result<void, string>>,
): Promise<Result<void, StreamDeliveryError>> {
  const settled = await Promise.allSettled(targets.map(({ handle }) => call(handle)));
  const failures = settled.flatMap((outcome, i): StreamFailure[] => {
    const sessionId = targets[i]?.sessionId ?? "";
    if (outcome.status === "rejected") {
      return [{ sessionId, reason: describeError(outcome.reason) }];
    }
    return outcome.value.isErr() ? [{ sessionId, reason: outcome.value.error }] : [];
  });
  return failures.length === 0 ? ok(undefined) : err({ failures });
}

function hasDeliver(adapter: AdapterEntry["adapter"]): adapter is Adapter {
  return "deliver" in adapter;
}

/**
 * No attachment, and no text left once rendered: a channel's renderer drops
 * what it can't show (Telegram's, an inline image) and trims.
 */
function rendersToNothing(rendered: RenderedMessage | string): boolean {
  return typeof rendered === "string"
    ? rendered.trim() === ""
    : rendered.text.trim() === "" &&
        (rendered.images ?? []).length === 0 &&
        (rendered.documents ?? []).length === 0;
}

/**
 * A reply as an adapter's batch `deliver` takes it. With attachments it is
 * always a `RenderedMessage`, so the adapter finds them on `.images` and
 * `.documents` even when the channel has no `renderOutput`.
 */
function renderReply(
  renderOutput: AdapterEntry["renderOutput"],
  content: string,
  images: readonly OutboundImage[] | undefined,
  documents: readonly OutboundDocument[] | undefined,
): RenderedMessage | string {
  const hasAttachments = (images && images.length > 0) || (documents && documents.length > 0);
  if (renderOutput) {
    return { ...renderOutput(content), ...(images && { images }), ...(documents && { documents }) };
  }
  return hasAttachments
    ? { text: content, ...(images && { images }), ...(documents && { documents }) }
    : content;
}
