import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { NoticeIdentity, NoticeOutcome } from "../agent/store/index.js";
import type { Transaction, Transactor } from "../db/index.js";
import { logger } from "../logger.js";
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
import { type SendNoticeDeps, sendNotice } from "./send-notice.js";
import type { Session, TransportStore } from "./store/index.js";
import {
  type Adapter,
  type DeliveryContext,
  isStreamingAdapter,
  type StreamingAdapter,
  type StreamOpts,
} from "./types.js";

/**
 * How a turn's primary target sessions are picked. `reply` is source routing:
 * the sessions that sent the turn's inbounds, a chat a system move has since
 * taken to another conversation among them. `broadcast` is every reachable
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
   * keys its handle by: the turn's `execution_key`.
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

/** The session can't take the part: it is gone, its user left the chat, its adapter isn't running, or the adapter lacks the capability. */
export interface SessionRefused {
  kind: "refused";
}

/** A text part with no attachment whose text renders to nothing on the session's channel. */
export interface NothingToSend {
  kind: "nothing_to_send";
}

/** Why `sendToSession` sent nothing. */
export type SendRefusal = SessionRefused | NothingToSend;

/**
 * Delivery to a conversation's sessions: a turn's fenced streams
 * (`fenced-streams.ts`), one part of a reply to one session
 * (`sendToSession`), and `notifyConversation`, which sends a one-shot text to
 * every active session. A notice has no turn whose inbounds would route it, so
 * it resolves no reply targets.
 */
export interface DeliveryRouter {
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
  /** The conversation's history changed, or a turn on it ended: tell each adapter whose clients read it. */
  historyChanged(conversationId: string): void;
  /** Send a notice to every active session of the conversation, once whatever its caller repeats. */
  notifyConversation(identity: NoticeIdentity, conversationId: string, text: string): Promise<void>;
  /**
   * `notifyConversation` for a notice about one turn: it also reaches the
   * chats that sent the turn's inbounds and that a system move has taken to
   * another conversation, as the turn's reply does.
   */
  notifyTurn(
    identity: NoticeIdentity,
    turn: { conversationId: string; inboundIds: ReadonlyArray<string> },
    text: string,
  ): Promise<void>;
  /** The sessions the turn's reply goes to for this routing, each with what its adapter can take. */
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

export interface DeliveryRouterDeps extends SendNoticeDeps {
  runInTx: Transactor;
  adapters: Map<string, AdapterEntry>;
  /** Narrowed so that a send's only read of a session is the one that decides whether it may get a reply. */
  transportStore: Pick<
    TransportStore,
    | "getActiveSessionsForConversation"
    | "getReceiveAllSessions"
    | "getReplySession"
    | "getSourceSessions"
  >;
}

/** Create a delivery router over the running adapters, by channel id. */
export function createDeliveryRouter(deps: DeliveryRouterDeps): DeliveryRouter {
  const { runInTx, adapters, transportStore } = deps;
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

    const sessions = uniqueById([...primarySessions, ...receiveAllSessions]);

    if (sessions.length === 0) {
      logger.warn({ conversationId: ctx.conversationId }, "no routing targets found");
    }
    return sessions;
  }

  /** Send a one-shot text to each session through its batch `deliver`; one session's failure is logged. */
  async function notifySessions(
    conversationId: string,
    sessions: ReadonlyArray<Session>,
    text: string,
  ): Promise<NoticeOutcome> {
    if (sessions.length === 0) {
      logger.warn({ conversationId }, "notifyConversation: no active sessions");
    }
    const sent: boolean[] = [];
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
        sent.push(true);
      } catch (err) {
        sent.push(false);
        logger.error(
          { err: loggableError(err), conversationId, channelId: session.channelId },
          "notifyConversation: deliver failed",
        );
      }
    }
    if (sent.includes(true)) return { status: "sent" };
    return { status: "failed", reason: sent.length === 0 ? "no_open_chat" : "post_failed" };
  }

  /** Claim the notice, then send it to the sessions `sessionsOf` reads. */
  async function notify(
    identity: NoticeIdentity,
    conversationId: string,
    text: string,
    sessionsOf: (tx: Transaction) => Promise<ReadonlyArray<Session>>,
  ): Promise<void> {
    await sendNotice(deps, identity, async (tx) => {
      const sessions = await sessionsOf(tx);
      return {
        kind: "send",
        notice: { status: "sending", conversationId, text, about: null },
        send: () => notifySessions(conversationId, sessions, text),
      };
    });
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

    historyChanged(conversationId) {
      for (const { adapter } of adapters.values()) {
        if (isStreamingAdapter(adapter)) adapter.historyChanged?.(conversationId);
      }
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
      // A chat the user left since the reply was planned (`/new`, `/end`) gets nothing.
      const session = await runInTx((tx) => transportStore.getReplySession(tx, sessionId));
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

    notifyConversation: (identity, conversationId, text) =>
      notify(identity, conversationId, text, (tx) =>
        transportStore.getActiveSessionsForConversation(tx, conversationId),
      ),

    notifyTurn: (identity, { conversationId, inboundIds }, text) =>
      notify(identity, conversationId, text, async (tx) =>
        uniqueById([
          ...(await transportStore.getActiveSessionsForConversation(tx, conversationId)),
          ...(await transportStore.getSourceSessions(tx, { conversationId, inboundIds })),
        ]),
      ),
  };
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

function uniqueById(sessions: ReadonlyArray<Session>): ReadonlyArray<Session> {
  return R.uniqueBy(sessions, ({ id }) => id);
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
