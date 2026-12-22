import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { StreamEvent } from "../../../llm/types.js";
import type { AdapterModule } from "../../adapter-module.js";
import { isReplyContent } from "../../reply-content.js";
import type { StreamHandle, StreamingAdapter } from "../../types.js";
import type { WebStreamRegistry } from "./stream-registry.js";

/** SSE `event:` names for the non-data lifecycle frames (stream events use the default event). */
const TURN_END = "turn-end";
/** Bound on remembered finished (runId, address) keys — see WebUiAdapter.#finished. */
const FINISHED_RUNS_CAP = 1_000;
const TURN_ABORT = "turn-abort";

/**
 * Per-turn stream handle for one tab. Writes each `StreamEvent` as a default
 * ("message") SSE frame to whichever connection is live for the address; turn
 * completion and failure are distinct named frames. It never closes the
 * connection — the SSE socket is long-lived per tab and carries every turn, so
 * `finish`/`abort` only mark the turn boundary and release the dedup slot.
 *
 * If the tab isn't connected, `registry.send` drops the frame (Phase 2a has no
 * replay buffer — a mid-stream disconnect loses in-flight deltas; the completed
 * turn still lands in history). Phase 2b adds `id:` + `Last-Event-ID` replay.
 * A dropped push stays ok; a content frame the tab didn't get fails `finish`,
 * so the tab doesn't count as having seen the reply stream. A tool's result
 * counts as received only after the tab received its tool's start: the
 * browser pairs a result with a pending tool of its name and drops it
 * otherwise.
 */
class WebStreamHandle implements StreamHandle {
  readonly #registry: WebStreamRegistry;
  readonly #platformAddress: string;
  readonly #onClose: () => void;
  readonly #finishTurn: () => void;
  /** A content frame reached no connection. */
  #dropped = false;
  /** The tools whose start the tab received and whose result it hasn't, in order. */
  #pendingTools: Array<{ id: string; name: string }> = [];

  constructor(
    registry: WebStreamRegistry,
    platformAddress: string,
    onClose: () => void,
    finishTurn: () => void,
  ) {
    this.#registry = registry;
    this.#platformAddress = platformAddress;
    this.#onClose = onClose;
    this.#finishTurn = finishTurn;
  }

  async push(event: StreamEvent): Promise<Result<void, string>> {
    const received = this.#registry.send(this.#platformAddress, { data: JSON.stringify(event) });
    const shown = received && this.#track(event);
    if (!shown && isReplyContent(event)) this.#dropped = true;
    return ok(undefined);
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
    // Turn-end emission is owned by the adapter (see #finishTurn): exactly
    // one DELIVERED turn-end frame per (runId, tab), with the boundary
    // re-invocations' phantom finishes doubling as retries while the tab
    // is disconnected. `abort` stays unconditional: a failure must always
    // reset the tab's UI.
    this.#finishTurn();
    this.#onClose();
    return this.#dropped ? err("a content frame reached no connection") : ok(undefined);
  }

  async abort(error: string): Promise<Result<void, string>> {
    this.#registry.send(this.#platformAddress, {
      event: TURN_ABORT,
      data: JSON.stringify({ message: error }),
    });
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
 * keying on `runId` alone would hand a second tab the first tab's handle. On an Inngest retry the same
 * `(runId, address)` pair reopens and returns the existing handle. The `:`
 * separator keeps the concatenation injective — a server-minted `runId` never
 * contains one, so no two distinct pairs collide on the same key (the key is
 * only ever compared for Map equality; it's never split back apart).
 */
class WebUiAdapter implements StreamingAdapter {
  readonly #registry: WebStreamRegistry;
  readonly #active = new Map<string, StreamHandle>();
  /**
   * `(runId, address)` keys whose turn-end frame has been DELIVERED to a live
   * connection. Consulted by #finishTurn. Insertion-ordered with a hard cap
   * so the per-turn entries can't grow without bound in a long-lived process.
   * Evicting the oldest is safe at this scale: a key only matters while its
   * run's trailing boundary invocations are still finishing (seconds), so a
   * wrongly-evicted key needs 1,000+ other runs to finish inside that window
   * — orders of magnitude beyond single-user reality — and the blast radius
   * is one duplicate turn-end frame, the same cosmetic frame the client
   * received on every boundary before emission was deduped at all. There is
   * no in-process replay-completion signal to tie retention to instead.
   */
  readonly #finished = new Set<string>();

  constructor(registry: WebStreamRegistry) {
    this.#registry = registry;
  }

  async openStream(platformAddress: string, runId: string): Promise<StreamHandle> {
    const key = `${runId}:${platformAddress}`;
    const existing = this.#active.get(key);
    if (existing) return existing;
    const handle = new WebStreamHandle(
      this.#registry,
      platformAddress,
      () => this.#active.delete(key),
      () => this.#finishTurn(key, platformAddress),
    );
    this.#active.set(key, handle);
    return handle;
  }

  /**
   * Emit the run's turn-end frame to this tab, exactly once — measured by
   * DELIVERY, not by attempts. Inngest re-invokes handle-message at every
   * step boundary and each invocation calls `delivery.finish()`, so after
   * the first finish frees the dedup slot every later boundary opens a
   * fresh handle and finishes it again. A frame from those phantom
   * finishes would reset the tab's running indicator mid-queue (the client
   * nulls its streaming id on every turn-end) — but while the tab is
   * DISCONNECTED they are the retry budget: the key is recorded only after
   * `registry.send` reports a live connection took the frame, so a tab
   * that reconnects during the run's trailing boundaries still gets its
   * lifecycle frame instead of a permanently stuck indicator. A tab that
   * never reconnects records nothing (there is no one to unstick, and the
   * SPA rebuilds state from history on its next load).
   */
  #finishTurn(key: string, platformAddress: string): void {
    if (this.#finished.has(key)) return;
    const delivered = this.#registry.send(platformAddress, { event: TURN_END, data: "{}" });
    if (!delivered) return;
    this.#finished.add(key);
    if (this.#finished.size > FINISHED_RUNS_CAP) {
      const oldest = this.#finished.values().next().value;
      if (oldest !== undefined) this.#finished.delete(oldest);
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
  setup: async (deps) => {
    if (!deps.webStream) {
      throw new Error("web adapter requires a WebStreamRegistry (deps.webStream)");
    }
    return { adapter: new WebUiAdapter(deps.webStream), functions: [] };
  },
};

export default web;
export { WebUiAdapter };
