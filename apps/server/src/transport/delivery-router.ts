import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import type { StreamEvent } from "../llm/types.js";
import { logger } from "../logger.js";
import { describeError } from "../util/describe-error.js";
import type {
  OutboundDocument,
  OutboundImage,
  OutboundVoice,
  RenderedMessage,
} from "./adapter-module.js";
import { isReplyContent } from "./reply-content.js";
import type { Session, TransportStore } from "./store/index.js";
import { type SealOutcome, type StreamFence, StreamKeyFence } from "./stream-fence.js";
import {
  type Adapter,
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
   * keys its handle by: the turn workflow's `execution_key`, or on Inngest the
   * run id.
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
   * earlier handle of the key: positive evidence the session saw the reply as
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
   * Deliver final content to batch (non-streaming) adapters after persist.
   * No-op for sessions handled by streaming adapters — those receive content
   * via `push` events during the loop.
   */
  deliverBatch(
    content: string,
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
 * A fenced handle on a stream key's iteration (`stream-fence.ts`): pushes
 * pass only under the iteration's largest lease, until it is sealed.
 *
 * @public `llmIteration` pushes and seals through it from build step 4d.
 */
export interface IterationStream {
  push(event: StreamEvent): Promise<Result<void, StreamDeliveryError>>;
  /** The iteration's outcome is stored; nothing more goes out for it. */
  seal(): SealOutcome;
}

/**
 * A handle for what follows a sealed iteration: tool cards, an apology, a
 * truncation notice. Pushes pass until the stream key closes.
 *
 * @public `completeIteration` and `degradedReply` push through it from build step 4d.
 */
export interface AppendStream {
  push(event: StreamEvent): Promise<Result<void, StreamDeliveryError>>;
}

/** `closeStream` has closed the key: this process opens nothing more on it. */
export interface StreamClosed {
  kind: "stream_closed";
}

/** How `closeStream` ends the key's handles: written out, or closed showing an error. */
export type StreamEnding = { kind: "finish" } | { kind: "abort"; error: string };

/** One session's stream at close, the evidence `finishStream` decides its coverage from. */
export interface ClosedSessionStream {
  sessionId: string;
  /** The iteration whose fenced prepare opened the session's handle; null for any other opening. */
  openedAtIteration: number | null;
  /** The handle replaced an earlier one, which may hold part of the reply. */
  replaced: boolean;
  /** The handle received reply content in this process. */
  carried: boolean;
  /** The adapter finished, or aborted, the handle without error. */
  closedCleanly: boolean;
  /** The generated media the handle reports it sent. */
  mediaSent: ReadonlyArray<string>;
}

/** What a stream key's close found: its sessions' streams and each sealed iteration with its lease. */
export interface ClosedStream {
  sessions: ReadonlyArray<ClosedSessionStream>;
  sealed: ReadonlyArray<{ iteration: number; lease: number }>;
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
  /** An unfenced handle for one invocation's pushes, for a turn with no stored iterations. */
  prepare(ctx: RoutingContext): Promise<DeliveryHandle>;
  /**
   * The process's stream for `ctx.streamKey`, fenced to one iteration and
   * lease; `stream_closed` once `closeStream` has run for the key.
   *
   * @public `llmIteration` calls it from build step 4d.
   */
  prepareIteration(
    ctx: RoutingContext,
    at: { iteration: number; lease: number },
  ): Promise<Result<IterationStream, StreamClosed>>;
  /**
   * The process's stream for `ctx.streamKey`, for appends after sealed
   * iterations; `stream_closed` once `closeStream` has run for the key.
   *
   * @public `completeIteration` and `degradedReply` call it from build step 4d.
   */
  prepareAppend(ctx: RoutingContext): Promise<Result<AppendStream, StreamClosed>>;
  /**
   * End every handle the key holds in this process and close the key, which
   * then refuses `prepareIteration` and `prepareAppend` and drops pushes from
   * handles already open. A repeat returns the first close's report. A key
   * this process never opened, or no longer holds, reports no sessions.
   *
   * @public `finishStream` calls it from build step 4e.
   */
  closeStream(streamKey: string, ending: StreamEnding): Promise<ClosedStream>;
  notifyConversation(conversationId: string, text: string): Promise<void>;
  /** The sessions `prepare` would reach for this routing, each with its voice capability. */
  resolveReplyTargets(ctx: ReplyRouting): Promise<ReadonlyArray<ReplyTarget>>;
  /**
   * Send one part to one session through its adapter's batch `deliver` or
   * `sendVoice`; `nothing_to_send` for a text part that would reach the chat
   * empty. An adapter failure rejects, for the caller's retry.
   */
  sendToSession(sessionId: string, outbound: SessionOutbound): Promise<Result<void, SendRefusal>>;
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
   * Each stream key's state in this process: what its sessions' streams
   * carried, the handles it holds and its fence. A key's prepares reuse the
   * adapter's handle, so this outlives the `DeliveryHandle` each one returns;
   * the least recently prepared key goes first past {@link MAX_STREAM_KEYS}.
   */
  const streams = new Map<string, StreamKeyState>();

  function stateFor(streamKey: string): StreamKeyState {
    const state = streams.get(streamKey) ?? {
      carried: new Map<string, StreamCarried>(),
      targets: new Map<string, StreamTarget>(),
      fence: new StreamKeyFence(),
      closedReport: null,
    };
    streams.delete(streamKey);
    streams.set(streamKey, state);
    for (const oldest of streams.keys()) {
      if (streams.size <= MAX_STREAM_KEYS) break;
      streams.delete(oldest);
    }
    return state;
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

  /**
   * Resolve the routing's sessions and open each streaming session's handle
   * under the key, recording a handle that replaced the session's earlier one
   * and the iteration whose fenced prepare opened it.
   */
  async function openTargets(ctx: RoutingContext, fence: StreamFence | null) {
    const sessions = await resolveSessions(ctx);
    const state = stateFor(ctx.streamKey);
    const { carried } = state;

    const streamTargets: StreamTarget[] = [];
    const batchTargets: BatchTarget[] = [];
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
        const target = {
          sessionId: session.id,
          platformAddress: session.platformAddress,
          entry,
          handle,
        };
        streamTargets.push(target);
        state.targets.set(session.id, target);
        const prior = carried.get(session.id);
        if (prior === undefined || prior.handle !== handle) {
          carried.set(session.id, {
            handle,
            content: false,
            replaced: prior !== undefined,
            openedAt: openedAtOf(fence),
          });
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
    return { streamTargets, batchTargets, voiceCapable, state };
  }

  /** Open the key's streams under `fence`, or refuse once the key has closed. */
  async function openFenced(
    ctx: RoutingContext,
    fence: StreamFence,
  ): Promise<Result<FencedPush, StreamClosed>> {
    if (stateFor(ctx.streamKey).fence.closed) return err({ kind: "stream_closed" });
    const { streamTargets, state } = await openTargets(ctx, fence);
    if (state.fence.closed) return err({ kind: "stream_closed" });
    state.fence.open(fence);
    return ok({
      fence: state.fence,
      push: async (event) => {
        const verdict = state.fence.push(fence, event);
        return match(verdict)
          .returnType<Promise<Result<void, StreamDeliveryError>>>()
          .with({ kind: "drop" }, async () => ok(undefined))
          .with({ kind: "forward", retract: null }, () =>
            pushTo(streamTargets, state.carried, event),
          )
          .with({ kind: "forward", retract: P.nonNullable }, async ({ retract }) => {
            const retracted = await pushTo(streamTargets, state.carried, retract);
            if (retracted.isErr()) return retracted;
            return pushTo(streamTargets, state.carried, event);
          })
          .exhaustive();
      },
    });
  }

  return {
    async prepare(ctx: RoutingContext): Promise<DeliveryHandle> {
      const opened = await openTargets(ctx, null);
      const { streamTargets, batchTargets, voiceCapable, state } = opened;
      const { carried } = state;

      return {
        push: (event) => pushTo(streamTargets, carried, event),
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
        async deliverBatch(content, images, documents): Promise<void> {
          for (const { platformAddress, adapter, renderOutput } of batchTargets) {
            await adapter.deliver(
              platformAddress,
              renderReply(renderOutput, content, images, documents),
            );
          }
        },
        canDeliverVoice(): boolean {
          return voiceCapable;
        },
      };
    },

    async prepareIteration(ctx, at) {
      const fence: StreamFence = { kind: "iteration", ...at };
      const opened = await openFenced(ctx, fence);
      return opened.map(({ push, fence: keyFence }) => ({
        push,
        seal: () => keyFence.seal(fence),
      }));
    },

    async prepareAppend(ctx) {
      const opened = await openFenced(ctx, { kind: "append" });
      return opened.map(({ push }) => ({ push }));
    },

    async closeStream(streamKey, ending): Promise<ClosedStream> {
      const state = stateFor(streamKey);
      if (state.closedReport !== null) return structuredClone(state.closedReport);
      state.fence.close();
      const targets = [...state.targets.values()];
      const ended = await match(ending)
        .with({ kind: "finish" }, () => fanOut(targets, (handle) => handle.finish()))
        .with({ kind: "abort" }, ({ error }) => fanOut(targets, (handle) => handle.abort(error)))
        .exhaustive();
      const failed = ended.match(
        (): ReadonlyArray<string> => [],
        ({ failures }) => failures.map((failure) => failure.sessionId),
      );
      const report: ClosedStream = {
        sessions: targets.map(({ sessionId, handle }) => {
          const stream = state.carried.get(sessionId);
          return {
            sessionId,
            openedAtIteration: stream?.openedAt ?? null,
            replaced: stream?.replaced ?? false,
            carried: stream?.content ?? false,
            closedCleanly: !failed.includes(sessionId),
            mediaSent: handle.sentMedia(),
          };
        }),
        sealed: state.fence.sealed(),
      };
      state.closedReport = report;
      return structuredClone(report);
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
          await adapter.deliver(session.platformAddress, rendered);
          return ok(undefined);
        })
        .with({ kind: "voice" }, async ({ audio }) => {
          if (adapter.sendVoice === undefined) return err({ kind: "refused" });
          await adapter.sendVoice(session.platformAddress, audio);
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
            { err, conversationId, channelId: session.channelId },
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

/** The stream keys whose state a router keeps. */
const MAX_STREAM_KEYS = 256;

/** One session's stream under a key: the handle it holds now, and what that handle received. */
interface StreamCarried {
  handle: StreamHandle;
  content: boolean;
  /** The handle replaced an earlier one, which may hold part of the reply. */
  replaced: boolean;
  /** The iteration whose fenced prepare opened the handle; null for any other opening. */
  openedAt: number | null;
}

/** A stream key's state in one process. */
interface StreamKeyState {
  carried: Map<string, StreamCarried>;
  /** The latest handle each session's prepare opened, which `closeStream` ends. */
  targets: Map<string, StreamTarget>;
  fence: StreamKeyFence;
  /** What the key's close found; null while it is open. */
  closedReport: ClosedStream | null;
}

/** A fenced prepare's pushes, and the key's fence they pass. */
interface FencedPush {
  push(event: StreamEvent): Promise<Result<void, StreamDeliveryError>>;
  fence: StreamKeyFence;
}

interface BatchTarget {
  platformAddress: string;
  adapter: Adapter;
  renderOutput?: ((markdown: string) => RenderedMessage) | undefined;
}

/** An open stream, and the session and adapter it delivers to. */
interface StreamTarget {
  sessionId: string;
  platformAddress: string;
  entry: AdapterEntry;
  handle: StreamHandle;
}

/**
 * Push `event` to every target and mark reply content on the sessions whose
 * handle took it.
 */
async function pushTo(
  targets: ReadonlyArray<StreamTarget>,
  carried: Map<string, StreamCarried>,
  event: StreamEvent,
): Promise<Result<void, StreamDeliveryError>> {
  const pushed = await fanOut(targets, (handle) => handle.push(event));
  if (isReplyContent(event)) {
    const failed = pushed.match(
      (): ReadonlyArray<string> => [],
      ({ failures }) => failures.map((failure) => failure.sessionId),
    );
    for (const { sessionId } of targets) {
      const stream = carried.get(sessionId);
      if (stream !== undefined && !failed.includes(sessionId)) stream.content = true;
    }
  }
  return pushed;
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

/** The iteration a fenced prepare opens a handle for; null for an append or an unfenced prepare. */
function openedAtOf(fence: StreamFence | null): number | null {
  return match(fence)
    .with({ kind: "iteration" }, ({ iteration }) => iteration)
    .with({ kind: "append" }, null, () => null)
    .exhaustive();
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
