/**
 * A stream key's fenced streams in one process (design/turn-workflow.md →
 * Streaming and delivery). The turn workflow's activities push through them:
 * `llmIteration` under its iteration and lease, the appends after a seal
 * without one. Every operation on a key runs one at a time, in arrival order,
 * so each sees the settled effect of the one before. What a handle was shown
 * is recorded per handle and iteration once the handle took it, and a lease
 * that takes over an iteration takes back, on each handle, what that handle
 * was shown under the leases it superseded.
 */

import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match, P } from "ts-pattern";
import type { StreamEvent } from "../llm/types.js";
import { describeError } from "../util/describe-error.js";
import type {
  AdapterEntry,
  ReplyRouting,
  RoutingContext,
  StreamDeliveryError,
  StreamFailure,
} from "./delivery-router.js";
import { isReplyContent } from "./reply-content.js";
import type { Session } from "./store/index.js";
import {
  createLeaseFence,
  EMPTY_LEDGER,
  joined,
  type LeaseFence,
  type Ledger,
  retractionOf,
  type SealOutcome,
  shown,
} from "./stream-fence.js";
import { isStreamingAdapter, type StreamHandle } from "./types.js";

/** A stream fenced to one iteration and lease. */
export interface IterationStream {
  /** Pass `event` to the prepare's handles while its lease is the iteration's and the key is open. */
  push(event: StreamEvent): Promise<Result<void, StreamDeliveryError>>;
  /**
   * The iteration's outcome is stored: nothing more goes out for it. A seal by
   * the iteration's lease first takes back, on each handle, what superseded
   * leases showed it and is still owed.
   */
  seal(): Promise<SealOutcome>;
}

/** A stream for what follows a sealed iteration: tool cards, the truncation notice, an apology. */
export interface AppendStream {
  push(event: StreamEvent): Promise<Result<void, StreamDeliveryError>>;
}

/** The key is closing or closed: this process opens and pushes nothing more on it. */
export interface StreamClosed {
  kind: "stream_closed";
}

/** How `closeStream` ends the key's handles: written out, or closed showing an error. */
export type StreamEnding = { kind: "finish" } | { kind: "abort"; error: string };

/** What one handle holds of one iteration at close. */
export interface ClosedIteration {
  iteration: number;
  /** The lease whose push the handle shows for the iteration. */
  lease: number;
  /** Every push to the handle for the iteration, and every take-back it owed, went through. */
  complete: boolean;
  /** The handle was sent a take-back of a superseded lease's output for the iteration. */
  tookBack: boolean;
}

/** One session's stream at close. */
export interface ClosedSessionStream {
  sessionId: string;
  /** The iteration whose prepare opened the handle; null for an append's. */
  openedAtIteration: number | null;
  /** The handle replaced an earlier one, which may hold part of the reply. */
  replaced: boolean;
  /** The handle took reply content. */
  carried: boolean;
  /** The adapter ended the handle without error. */
  closedCleanly: boolean;
  /** The generated media the handle reports it sent. */
  mediaSent: ReadonlyArray<string>;
  /** Each iteration whose prepare reached the handle, in iteration order. */
  iterations: ReadonlyArray<ClosedIteration>;
}

/** What a key's close found: its sessions' streams and each sealed iteration with its lease. */
export interface ClosedStream {
  sessions: ReadonlyArray<ClosedSessionStream>;
  sealed: ReadonlyArray<{ iteration: number; lease: number }>;
}

/**
 * The session's stream carried the reply: its handle was opened by iteration
 * 1, holds every sealed iteration under the lease that sealed it, completely
 * and with nothing taken back, and closed cleanly. A take-back rules a session
 * out because Telegram can't take back text already sent as a finished chunk,
 * and the router can't tell whether it was.
 *
 * @public `finishStream` decides each session's coverage with it.
 */
export function isStreamCovered(
  session: ClosedSessionStream,
  sealed: ClosedStream["sealed"],
): boolean {
  return (
    session.openedAtIteration === 1 &&
    !session.replaced &&
    session.closedCleanly &&
    sealed.every(({ iteration, lease }) =>
      session.iterations.some(
        (held) =>
          held.iteration === iteration && held.lease === lease && held.complete && !held.tookBack,
      ),
    )
  );
}

export interface FencedStreamsDeps {
  adapters: Map<string, AdapterEntry>;
  resolveSessions(ctx: ReplyRouting): Promise<ReadonlyArray<Session>>;
}

export interface FencedStreams {
  prepareIteration(
    ctx: RoutingContext,
    at: { iteration: number; lease: number },
  ): Promise<Result<IterationStream, StreamClosed>>;
  prepareAppend(ctx: RoutingContext): Promise<Result<AppendStream, StreamClosed>>;
  closeStream(streamKey: string, ending: StreamEnding): Promise<ClosedStream>;
}

/** The closed keys whose reports a router keeps; an open or closing key is always kept. */
const MAX_CLOSED_KEYS = 256;

const CLOSED: StreamClosed = Object.freeze({ kind: "stream_closed" });

/** What one handle was shown of one iteration. */
interface HandleIteration {
  /** The lease whose pushes the handle shows; a superseded lease while it is owed a take-back. */
  lease: number;
  /** What `lease` delivered to the handle. */
  shown: Ledger;
  /** What superseded leases delivered to the handle and no take-back has yet removed. */
  owed: Ledger;
  tookBack: boolean;
  /** A push or take-back for the iteration failed on the handle. */
  failed: boolean;
}

interface FencedHandle {
  sessionId: string;
  handle: StreamHandle;
  openedAt: number | null;
  replaced: boolean;
  content: boolean;
  iterations: Map<number, HandleIteration>;
}

type KeyStatus =
  | { kind: "open" }
  | { kind: "closing"; report: Promise<ClosedStream> }
  | { kind: "closed"; report: ClosedStream };

interface FencedKey {
  status: KeyStatus;
  /** The tail of the key's operations, each run after the one before settles. */
  queue: Promise<void>;
  leases: LeaseFence;
  /** The latest handle each session's prepare opened. */
  handles: Map<string, FencedHandle>;
}

export function createFencedStreams(deps: FencedStreamsDeps): FencedStreams {
  const keys = new Map<string, FencedKey>();

  function keyFor(streamKey: string): FencedKey {
    const held = keys.get(streamKey);
    if (held !== undefined) return held;
    const key: FencedKey = {
      status: { kind: "open" },
      queue: Promise.resolve(),
      leases: createLeaseFence(),
      handles: new Map(),
    };
    keys.set(streamKey, key);
    return key;
  }

  /** Forget the oldest closed keys past {@link MAX_CLOSED_KEYS}. */
  function evictClosed(): void {
    const closed = [...keys.entries()].filter(([, key]) => isClosed(key.status));
    for (const [streamKey] of closed.slice(0, Math.max(0, closed.length - MAX_CLOSED_KEYS))) {
      keys.delete(streamKey);
    }
  }

  function serial<T>(key: FencedKey, operation: () => Promise<T>): Promise<T> {
    const run = key.queue.then(operation);
    key.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Open each streaming session's handle under the key, checking before each
   * open that the key is still open. A handle opened is recorded on the key
   * at once, so a close ends it.
   */
  async function openHandles(
    key: FencedKey,
    ctx: RoutingContext,
    openedAt: number | null,
  ): Promise<Result<ReadonlyArray<FencedHandle>, StreamClosed>> {
    const sessions = await deps.resolveSessions(ctx);
    const opened: FencedHandle[] = [];
    for (const session of sessions) {
      const entry = deps.adapters.get(session.channelId);
      if (entry === undefined || !isStreamingAdapter(entry.adapter)) continue;
      if (!isOpen(key.status)) return err(CLOSED);
      const handle = await entry.adapter.openStream(
        session.platformAddress,
        ctx.streamKey,
        ctx.streamOpts,
      );
      const prior = key.handles.get(session.id);
      const fenced: FencedHandle =
        prior !== undefined && prior.handle === handle
          ? prior
          : {
              sessionId: session.id,
              handle,
              openedAt,
              replaced: prior !== undefined,
              content: false,
              iterations: new Map(),
            };
      key.handles.set(session.id, fenced);
      opened.push(fenced);
    }
    return ok(opened);
  }

  /** The handles of `opened` the key still holds: a later prepare may have replaced one. */
  function held(key: FencedKey, opened: ReadonlyArray<FencedHandle>): ReadonlyArray<FencedHandle> {
    return opened.filter((fenced) => key.handles.get(fenced.sessionId) === fenced);
  }

  /** Send the handle the take-back it owes for `iteration`, if any. */
  async function takeBack(fenced: FencedHandle, iteration: number): Promise<Result<void, string>> {
    const record = fenced.iterations.get(iteration);
    const retract = record === undefined ? null : retractionOf(record.owed);
    if (record === undefined || retract === null) return ok(undefined);
    const sent = await send(fenced.handle, retract);
    if (sent.isOk()) {
      record.owed = EMPTY_LEDGER;
      record.tookBack = true;
    } else {
      record.failed = true;
    }
    return sent;
  }

  /** Push `event` to each handle, recording on each what it took, and collect the failures. */
  async function pushEach(
    targets: ReadonlyArray<FencedHandle>,
    event: StreamEvent,
    iteration: number | null,
  ): Promise<Result<void, StreamDeliveryError>> {
    const failures = await Promise.all(
      targets.map(async (fenced): Promise<StreamFailure | null> => {
        const record = iteration === null ? undefined : fenced.iterations.get(iteration);
        if (iteration !== null) {
          const back = await takeBack(fenced, iteration);
          if (back.isErr()) return { sessionId: fenced.sessionId, reason: back.error };
        }
        const sent = await send(fenced.handle, event);
        if (sent.isErr()) {
          if (record !== undefined) record.failed = true;
          return { sessionId: fenced.sessionId, reason: sent.error };
        }
        if (record !== undefined) record.shown = shown(record.shown, event);
        if (isReplyContent(event)) fenced.content = true;
        return null;
      }),
    );
    const failed = failures.filter((failure) => failure !== null);
    return failed.length === 0 ? ok(undefined) : err({ failures: failed });
  }

  function iterationStream(
    key: FencedKey,
    iteration: number,
    lease: number,
    opened: ReadonlyArray<FencedHandle>,
  ): IterationStream {
    return {
      push: (event) =>
        serial(key, async () => {
          if (!isOpen(key.status) || !key.leases.isCurrent(iteration, lease)) return ok(undefined);
          return pushEach(held(key, opened), event, iteration);
        }),
      seal: () =>
        serial(key, async () => {
          const outcome = key.leases.seal(iteration, lease);
          await match(outcome)
            .with({ kind: "sealed" }, () =>
              Promise.all([...key.handles.values()].map((fenced) => takeBack(fenced, iteration))),
            )
            .with({ kind: "stale" }, { kind: "not_opened" }, async () => undefined)
            .exhaustive();
          return outcome;
        }),
    };
  }

  /**
   * `lease` took over `iteration`: what each held handle was shown under the
   * leases it supersedes is owed back. A handle this prepare reaches moves to
   * `lease`; one it doesn't keeps the superseded lease, so it reads uncovered.
   */
  function enterLease(
    key: FencedKey,
    iteration: number,
    lease: number,
    opened: ReadonlyArray<FencedHandle>,
  ): void {
    for (const fenced of key.handles.values()) {
      const record = fenced.iterations.get(iteration);
      if (record === undefined || record.lease >= lease) continue;
      record.owed = joined(record.owed, record.shown);
      record.shown = EMPTY_LEDGER;
    }
    for (const fenced of opened) {
      const record = fenced.iterations.get(iteration);
      if (record === undefined) {
        fenced.iterations.set(iteration, {
          lease,
          shown: EMPTY_LEDGER,
          owed: EMPTY_LEDGER,
          tookBack: false,
          failed: false,
        });
      } else if (record.lease < lease) {
        record.lease = lease;
      }
    }
  }

  async function endKey(key: FencedKey, ending: StreamEnding): Promise<ClosedStream> {
    const targets = [...key.handles.values()];
    const ended = await Promise.all(
      targets.map((fenced) =>
        match(ending)
          .with({ kind: "finish" }, () => settle(() => fenced.handle.finish()))
          .with({ kind: "abort" }, ({ error }) => settle(() => fenced.handle.abort(error)))
          .exhaustive(),
      ),
    );
    return {
      sessions: targets.map((fenced, i) => ({
        sessionId: fenced.sessionId,
        openedAtIteration: fenced.openedAt,
        replaced: fenced.replaced,
        carried: fenced.content,
        closedCleanly: ended[i]?.isOk() ?? false,
        mediaSent: [...fenced.handle.sentMedia()],
        iterations: [...fenced.iterations.entries()]
          .map(([iteration, record]) => ({
            iteration,
            lease: record.lease,
            complete: !record.failed && retractionOf(record.owed) === null,
            tookBack: record.tookBack,
          }))
          .sort((a, b) => a.iteration - b.iteration),
      })),
      sealed: key.leases.sealed(),
    };
  }

  return {
    async prepareIteration(ctx, { iteration, lease }) {
      const key = keyFor(ctx.streamKey);
      return serial(key, async () => {
        if (!isOpen(key.status)) return err(CLOSED);
        const opening = key.leases.open(iteration, lease);
        return match(opening)
          .returnType<Promise<Result<IterationStream, StreamClosed>>>()
          .with({ kind: "superseded" }, async () => ok(iterationStream(key, iteration, lease, [])))
          .with({ kind: P.union("first", "current", "took_over") }, async () => {
            const opened = await openHandles(key, ctx, iteration);
            if (opened.isErr()) return err(opened.error);
            enterLease(key, iteration, lease, opened.value);
            await Promise.all(
              [...key.handles.values()].map((fenced) => takeBack(fenced, iteration)),
            );
            return ok(iterationStream(key, iteration, lease, opened.value));
          })
          .exhaustive();
      });
    },

    async prepareAppend(ctx) {
      const key = keyFor(ctx.streamKey);
      return serial(key, async () => {
        if (!isOpen(key.status)) return err(CLOSED);
        const opened = await openHandles(key, ctx, null);
        return opened.map(
          (handles): AppendStream => ({
            push: (event) =>
              serial(key, async () => {
                if (!isOpen(key.status)) return ok(undefined);
                return pushEach(held(key, handles), event, null);
              }),
          }),
        );
      });
    },

    async closeStream(streamKey, ending) {
      const key = keyFor(streamKey);
      return match(key.status)
        .with({ kind: "closed" }, ({ report }) => structuredClone(report))
        .with({ kind: "closing" }, async ({ report }) => structuredClone(await report))
        .with({ kind: "open" }, async () => {
          const report = serial(key, () => endKey(key, ending));
          key.status = { kind: "closing", report };
          const closed = await report;
          key.status = { kind: "closed", report: closed };
          evictClosed();
          return structuredClone(closed);
        })
        .exhaustive();
    },
  };
}

function isOpen(status: KeyStatus): boolean {
  return match(status)
    .with({ kind: "open" }, () => true)
    .with({ kind: "closing" }, { kind: "closed" }, () => false)
    .exhaustive();
}

function isClosed(status: KeyStatus): boolean {
  return match(status)
    .with({ kind: "closed" }, () => true)
    .with({ kind: "open" }, { kind: "closing" }, () => false)
    .exhaustive();
}

/** A handle call's result, a throw or rejection counted as a failure. */
async function settle(call: () => Promise<Result<void, string>>): Promise<Result<void, string>> {
  return await ResultAsync.fromPromise(Promise.resolve().then(call), describeError).andThen(
    (result) => result,
  );
}

function send(handle: StreamHandle, event: StreamEvent): Promise<Result<void, string>> {
  return settle(() => handle.push(event));
}
