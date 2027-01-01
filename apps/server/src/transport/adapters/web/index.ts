import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { StreamEvent } from "../../../llm/types.js";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { AdapterModule } from "../../adapter-module.js";
import { isReplyContent } from "../../reply-content.js";
import type { Transport } from "../../transport.js";
import type {
  ChannelAction,
  ChannelActionKind,
  ChannelActionVerdict,
  StreamHandle,
  StreamingAdapter,
  StreamOpts,
} from "../../types.js";
import type { SseFrame, TabStream, WebStreamRegistry } from "./stream-registry.js";

/** SSE `event:` names for the non-data lifecycle frames (stream events use the default event). */
const TURN_END = "turn-end";
/** Bound on remembered finished (runId, address) keys — see WebUiAdapter.#finished. */
const FINISHED_RUNS_CAP = 1_000;
const TURN_ABORT = "turn-abort";
// The rest carry a bare id. It isn't JSON, so a client that doesn't know the
// name skips the frame.
/** The turn, by its stream key, that the events after it belong to. */
const TURN_START = "turn-start";
/** The history of the tab's conversation has something new to read. */
const HISTORY_CHANGED = "history-changed";
/** A system move took the tab to this conversation. */
const MOVED = "moved";

/** One turn's stream at one tab. */
interface TurnAtTab {
  platformAddress: string;
  conversationId: string;
  runId: string;
}

/**
 * Per-turn stream handle for one tab. Writes each `StreamEvent` as a default
 * ("message") SSE frame to the tab's live stream, if that is on the turn's
 * conversation, naming the turn to each stream first; turn completion and
 * failure are distinct named frames. It never closes the connection — the SSE
 * socket is long-lived per tab and carries every turn, so `finish`/`abort`
 * only mark the turn boundary and release the dedup slot.
 *
 * A tab that isn't on the conversation gets nothing (Phase 2a has no replay
 * buffer): it reads the reply from history once that is stored. Phase 2b adds
 * `id:` + `Last-Event-ID` replay.
 *
 * A dropped push stays ok; a content frame the tab didn't get fails `finish`,
 * so the tab doesn't count as having seen the reply stream. A tool's result
 * counts as received only after the tab received its tool's start: the
 * browser pairs a result with a pending tool of its name and drops it
 * otherwise.
 */
class WebStreamHandle implements StreamHandle {
  readonly #registry: WebStreamRegistry;
  readonly #tab: TurnAtTab;
  readonly #onClose: () => void;
  readonly #finishTurn: () => void;
  /** The stream the turn was named to last; null before any. */
  #namedTo: TabStream | null = null;
  /** A content frame reached no stream. */
  #dropped = false;
  /** The tools whose start the tab received and whose result it hasn't, in order. */
  #pendingTools: Array<{ id: string; name: string }> = [];

  constructor(
    registry: WebStreamRegistry,
    tab: TurnAtTab,
    onClose: () => void,
    finishTurn: () => void,
  ) {
    this.#registry = registry;
    this.#tab = tab;
    this.#onClose = onClose;
    this.#finishTurn = finishTurn;
  }

  async push(event: StreamEvent): Promise<Result<void, string>> {
    const received = this.#send({ data: JSON.stringify(event) });
    const shown = received && this.#track(event);
    if (!shown && isReplyContent(event)) this.#dropped = true;
    return ok(undefined);
  }

  /** Write a frame to the tab's stream, naming the turn first on one it hasn't been named to. */
  #send(frame: SseFrame): boolean {
    const stream = this.#stream();
    if (stream === undefined) return false;
    if (stream !== this.#namedTo) {
      if (!stream.connection.send({ event: TURN_START, data: this.#tab.runId })) return false;
      this.#namedTo = stream;
    }
    return stream.connection.send(frame);
  }

  #stream(): TabStream | undefined {
    return this.#registry.streamFor(this.#tab.platformAddress, this.#tab.conversationId);
  }

  /**
   * Follow the browser's pairing of tool frames it received: whether the tab
   * can show the event, as far as a tool's result is concerned.
   */
  #track(event: StreamEvent): boolean {
    return match(event)
      .with({ type: "tool_start" }, ({ id, name }) => {
        this.#pendingTools.push({ id, name });
        return true;
      })
      .with({ type: "tool_result" }, ({ name }) => {
        const at = this.#pendingTools.findLastIndex((tool) => tool.name === name);
        if (at === -1) return false;
        this.#pendingTools.splice(at, 1);
        return true;
      })
      .with({ type: "retract" }, ({ toolUseIds }) => {
        this.#pendingTools = this.#pendingTools.filter(({ id }) => !toolUseIds.includes(id));
        return true;
      })
      .with({ type: P.union("text_delta", "thinking_delta", "status") }, () => true)
      .exhaustive();
  }

  async finish(): Promise<Result<void, string>> {
    // The adapter owns the turn-end frame (see #finishTurn): at most one per
    // (runId, tab). `abort` stays unconditional: a failure must always reset
    // the tab's UI.
    this.#finishTurn();
    this.#onClose();
    return this.#dropped ? err("a content frame reached no connection") : ok(undefined);
  }

  async abort(error: string): Promise<Result<void, string>> {
    this.#send({ event: TURN_ABORT, data: JSON.stringify({ message: error }) });
    this.#onClose();
    return ok(undefined);
  }

  /** The handle runs no progress hint; the tab's running state follows the turn's frames. */
  setQuiet(): void {}

  /** The handle forwards events and sends no media of its own. */
  sentMedia(): ReadonlyArray<string> {
    return [];
  }
}

/**
 * SSE streaming adapter for the web channel. A pure `StreamingAdapter` — web has
 * no batch path, so the DeliveryRouter's `notifyConversation` skips it via the
 * `hasDeliver` guard (web push-on-schedule is a separate, deferred concern).
 *
 * Dedup is keyed by `(runId, platformAddress)`: one conversation fans out to
 * every tab watching it (each a `receive:"all"` session on its own address), so
 * keying on `runId` alone would hand a second tab the first tab's handle. While
 * a handle is open, opening its `(runId, address)` pair again returns it. The
 * tab ids the SPA mints contain no `:`, so no two pairs share a key.
 */
class WebUiAdapter implements StreamingAdapter {
  readonly #registry: WebStreamRegistry;
  readonly #resolveSession: Transport["resolveSession"];
  readonly #active = new Map<string, StreamHandle>();
  /**
   * `(runId, address)` keys whose turn-end frame has been DELIVERED to a live
   * connection. Consulted by #finishTurn. Insertion-ordered with a hard cap
   * so the per-turn entries can't grow without bound in a long-lived process.
   * A key evicted too early costs one duplicate turn-end frame.
   */
  readonly #finished = new Set<string>();

  constructor(registry: WebStreamRegistry, resolveSession: Transport["resolveSession"]) {
    this.#registry = registry;
    this.#resolveSession = resolveSession;
  }

  async openStream(
    platformAddress: string,
    runId: string,
    _opts: StreamOpts | undefined,
    conversationId: string,
  ): Promise<StreamHandle> {
    // Not awaited: the router drops an open past its deadline, and one that
    // settled later would leave a handle nothing closes.
    void this.#followMove(platformAddress, conversationId);
    const key = `${runId}:${platformAddress}`;
    const existing = this.#active.get(key);
    if (existing) return existing;
    const tab: TurnAtTab = { platformAddress, conversationId, runId };
    const handle = new WebStreamHandle(
      this.#registry,
      tab,
      () => this.#active.delete(key),
      () => this.#finishTurn(key, tab),
    );
    this.#active.set(key, handle);
    return handle;
  }

  /**
   * Send the run's turn-end frame to this tab, at most once: a second would
   * reset the tab's running indicator while the next turn streams. The run
   * counts as finished once a live stream took the frame. A tab that is away
   * then misses it and learns from history that no turn is running.
   */
  #finishTurn(key: string, { platformAddress, conversationId }: TurnAtTab): void {
    if (this.#finished.has(key)) return;
    const stream = this.#registry.streamFor(platformAddress, conversationId);
    if (stream?.connection.send({ event: TURN_END, data: "{}" }) !== true) return;
    this.#finished.add(key);
    if (this.#finished.size > FINISHED_RUNS_CAP) {
      const oldest = this.#finished.values().next().value;
      if (oldest !== undefined) this.#finished.delete(oldest);
    }
  }

  /**
   * Tell a tab that shows another conversation to open this one, if a system
   * move is what took its session here. The stream is read before the session:
   * a tab that switched chats has its session off this conversation before its
   * new stream registers, so that stream is never told to go back.
   */
  async #followMove(platformAddress: string, conversationId: string): Promise<void> {
    const stream = this.#registry.streamAt(platformAddress);
    if (stream === undefined || stream.conversationId === conversationId) return;
    try {
      const session = await this.#resolveSession(platformAddress);
      if (session?.conversationId !== conversationId) return;
    } catch (error) {
      logger.warn({ err: loggableError(error), conversationId }, "web tab not told of its move");
      return;
    }
    stream.connection.send({ event: MOVED, data: conversationId });
  }

  /**
   * A scheduled skill's result is posted whether or not a tab is connected:
   * the conversation's history lists it, and the frame only tells the tab to
   * read it there (design/skills-runs.md → Scheduled results). A question its
   * feature lists is likewise posted without a tab: the conversation's page
   * lists it, and the same frame has an open tab read the list
   * (design/web-ui.md → What waits for an answer). One that isn't
   * listed has nowhere to stand here.
   */
  async act(action: ChannelAction): Promise<ChannelActionVerdict<ChannelActionKind>> {
    if (action.kind === "post_question") {
      if (action.listedIn === null) return { kind: "unsupported" };
      await this.#tellToRead(action.platformAddress, action.listedIn);
      return { kind: "performed", action: action.kind, outcome: "posted" };
    }
    if (action.kind !== "post_skill_result") return { kind: "unsupported" };
    await this.#tellToRead(action.platformAddress, action.conversationId);
    return { kind: "performed", action: action.kind, outcome: "posted" };
  }

  /** Tell the tab, once it shows the conversation, to read its history and what waits in it. */
  async #tellToRead(platformAddress: string, conversationId: string): Promise<void> {
    await this.#followMove(platformAddress, conversationId);
    this.#registry
      .streamFor(platformAddress, conversationId)
      ?.connection.send({ event: HISTORY_CHANGED, data: conversationId });
  }

  historyChanged(conversationId: string): void {
    for (const { connection } of this.#registry.streamsOf(conversationId)) {
      connection.send({ event: HISTORY_CHANGED, data: conversationId });
    }
  }

  async stop(): Promise<void> {
    this.#active.clear();
    this.#finished.clear();
  }

  /** No receive loop: tabs reach the web server, which answers `/health` itself. */
  liveness(): null {
    return null;
  }
}

/**
 * Web channel adapter module. The streaming registry is the bridge to the SSE
 * routes and is injected at boot; its absence is a wiring bug, so setup fails
 * loud rather than degrading to a no-op.
 */
const web: AdapterModule = {
  channelType: "web",
  questions: true,
  // A tab whose stream has ended shows nothing, whatever session its address still has.
  isSomeoneThere: (platformAddress, streams) => streams.has(platformAddress),
  setup: async (deps) => {
    if (!deps.webStream) {
      throw new Error("web adapter requires a WebStreamRegistry (deps.webStream)");
    }
    return { adapter: new WebUiAdapter(deps.webStream, deps.transport.resolveSession) };
  },
};

export default web;
export { WebUiAdapter };
