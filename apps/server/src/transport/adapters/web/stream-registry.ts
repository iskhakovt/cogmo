/**
 * Process-local bridge between the web SSE routes (connection side) and the
 * `WebUiAdapter` (delivery side). The agent loop runs in the same process as the
 * UI server, so the adapter can write streamed events straight to the open
 * `ServerResponse` a browser tab holds — keyed by the tab's per-tab
 * `platformAddress`.
 *
 * Pure by design: it knows nothing about `node:http`. The route supplies an
 * `SseConnection` that owns the actual `ServerResponse` writes; the registry
 * maps an address to the stream that is live for it, and each stream names the
 * one conversation it may carry (design/web-ui.md → Chat path).
 */

/** One server-sent-events frame. Serialized to the wire by the route's `SseConnection`. */
export interface SseFrame {
  /** SSE `event:` field. Omit for the default ("message") event. */
  event?: string;
  /** SSE `data:` payload, already serialized. */
  data: string;
  /**
   * SSE `id:` field — the `Last-Event-ID` reconnect cursor. Unused in Phase 2a
   * (no replay); Phase 2b assigns it from the per-turn event sequence.
   */
  id?: string;
}

/** A live SSE connection for one browser tab. Owned by the route; the registry only references it. */
export interface SseConnection {
  /**
   * Write one frame. Returns whether it actually reached the socket —
   * `false` when the underlying response is already gone. Registration
   * outlives the socket by a tick (the route deregisters from the response's
   * async `close` event), so "a connection is registered" is not the same
   * claim as "the frame was delivered", and callers that dedup on delivery
   * need the stronger one.
   */
  send(frame: SseFrame): boolean;
}

/** One tab's open stream, for the one conversation it was opened for. */
export interface TabStream {
  readonly conversationId: string;
  readonly connection: SseConnection;
}

/** A turn streaming to a tab, whether or not the tab is on its conversation now. */
interface OpenTurn {
  platformAddress: string;
  conversationId: string;
}

/**
 * Tells a tab that a reply it wasn't shown in full is in its conversation's
 * history. The data is the bare conversation id: every client skips a named
 * frame whose data isn't JSON unless it knows the name.
 */
const REPLY_STORED = "reply-stored";

/**
 * Maps a per-tab `platformAddress` to its currently-live stream. A tab
 * reconnecting replaces its entry (last writer wins); the stale stream's
 * deregister is a no-op because it only removes the entry if it still owns it.
 */
export class WebStreamRegistry {
  readonly #streams = new Map<string, TabStream>();
  readonly #turns = new Set<OpenTurn>();
  /** The latest turn each stream showed from start to end. */
  readonly #shown = new WeakMap<TabStream, string>();

  /**
   * Register `connection` as the live stream of `conversationId` for
   * `platformAddress`, returning a deregister callback. The callback removes
   * the entry only if the stream is still the registered one, so a reconnect
   * that replaced it isn't clobbered when the old connection later closes.
   */
  register(platformAddress: string, conversationId: string, connection: SseConnection): () => void {
    const stream: TabStream = { conversationId, connection };
    this.#streams.set(platformAddress, stream);
    return () => {
      if (this.#streams.get(platformAddress) === stream) {
        this.#streams.delete(platformAddress);
      }
    };
  }

  /** The tab's live stream, if it was opened for `conversationId`: the only one that may carry its text. */
  streamFor(platformAddress: string, conversationId: string): TabStream | undefined {
    const stream = this.streamAt(platformAddress);
    return stream?.conversationId === conversationId ? stream : undefined;
  }

  /** The tab's live stream, whichever conversation it is for. */
  streamAt(platformAddress: string): TabStream | undefined {
    return this.#streams.get(platformAddress);
  }

  /** A turn of `conversationId` started streaming to the tab; the callback ends it. */
  openTurn(platformAddress: string, conversationId: string): () => void {
    const turn: OpenTurn = { platformAddress, conversationId };
    this.#turns.add(turn);
    return () => {
      this.#turns.delete(turn);
    };
  }

  /** Whether a turn of `conversationId` still owes the tab its end. */
  isTurnOpen(platformAddress: string, conversationId: string): boolean {
    return [...this.#turns].some(
      (turn) => turn.platformAddress === platformAddress && turn.conversationId === conversationId,
    );
  }

  /** `stream` showed the whole of the turn that streams under `streamKey`. */
  markShown(stream: TabStream, streamKey: string): void {
    this.#shown.set(stream, streamKey);
  }

  /** The turn's reply is in history: tell the conversation's tabs that weren't shown all of it. */
  replyStored(reply: { conversationId: string; streamKey: string }): void {
    for (const stream of this.#streams.values()) {
      if (stream.conversationId !== reply.conversationId) continue;
      if (this.#shown.get(stream) === reply.streamKey) continue;
      stream.connection.send({ event: REPLY_STORED, data: reply.conversationId });
    }
  }

  /** Whether a tab holds a live connection at `platformAddress`. */
  has(platformAddress: string): boolean {
    return this.#streams.has(platformAddress);
  }

  /** Number of live connections — for diagnostics and tests. */
  get size(): number {
    return this.#streams.size;
  }
}
