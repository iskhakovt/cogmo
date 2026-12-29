/**
 * A stream key's fenced streams in one process (design/turn-workflow.md →
 * Streaming and delivery). The turn workflow's activities push through them:
 * `llmIteration` under its iteration and lease, the appends after a seal
 * without one. Every operation on a key runs one at a time, in arrival order,
 * so each sees the settled effect of the one before; a close takes effect when
 * it is called, so a push or seal queued before it finds the key closing and
 * sends and records nothing; a quiet takes effect when called too. What a
 * handle was shown is recorded per physical handle and iteration once the
 * handle took it; sessions link onto handles, and an adapter may hand two
 * sessions one handle. A lease that takes over an iteration takes back, on
 * every handle the key holds, what that handle was shown under the leases it
 * superseded; an append stream takes back a whole iteration the same way.
 * Every adapter call runs under a deadline: a handle whose call runs out is
 * quarantined, skipped by every later push, and sent its ending at close
 * without the close waiting for it.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { StreamEvent } from "../llm/types.js";
import { logger } from "../logger.js";
import { describeError } from "../util/describe-error.js";
import type { AdapterEntry, ReplyRouting, RoutingContext } from "./delivery-router.js";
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

/** A stream target a push could not reach. */
interface StreamFailure {
  sessionId: string;
  reason: string;
}

/** The stream targets a push could not reach, each with its reason. */
export interface StreamDeliveryError {
  readonly failures: ReadonlyArray<StreamFailure>;
}

/** A stream fenced to one iteration and lease. */
export interface IterationStream {
  /** Pass `event` to the prepare's handles while its lease is the iteration's and the key is open. */
  push(event: StreamEvent): Promise<Result<void, StreamDeliveryError>>;
  /**
   * The iteration's outcome is stored: nothing more goes out for it. A seal by
   * the iteration's lease first takes back, on each handle, what superseded
   * leases showed it and is still owed. Once the key is closing a seal sends
   * and records nothing.
   */
  seal(): Promise<SealOutcome | StreamClosed>;
}

/** A stream for what follows a sealed iteration: tool cards, the truncation notice, an apology. */
export interface AppendStream {
  push(event: StreamEvent): Promise<Result<void, StreamDeliveryError>>;
  /**
   * Take back, on every handle the key holds, what it shows of `iteration`,
   * whose output the turn won't keep: the same per-handle take-back a lease
   * that takes over sends, so a handle that took it is sent nothing again.
   * A take-back that fails is owed, and the next call sends it. Not an append.
   */
  takeBack(iteration: number): Promise<Result<void, StreamDeliveryError>>;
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
  /** The lease whose pushes the handle shows for the iteration. */
  lease: number;
  /** The handle shows output for the iteration, or is still owed its take-back. */
  shows: boolean;
  /**
   * The handle took every push of `lease` for the iteration, from its first,
   * and every take-back it owed.
   */
  complete: boolean;
  /** The handle was sent a take-back of a superseded lease's output for the iteration. */
  tookBack: boolean;
}

/** One session's stream at close, read from the handle the session is linked to. */
export interface ClosedSessionStream {
  sessionId: string;
  /** The iteration whose prepare linked the session to its handle; null for an append's. */
  openedAtIteration: number | null;
  /** The session's handle replaced an earlier one, which may hold part of the reply. */
  replaced: boolean;
  /** The handle was already open under another session when this session reached it. */
  inherited: boolean;
  /** The handle took reply content. */
  carried: boolean;
  /** The adapter ended the handle without error, inside the deadline. */
  closedCleanly: boolean;
  /** The generated media the handle reports it sent. */
  mediaSent: ReadonlyArray<string>;
  /** The appends the handle took. */
  appendsTaken: number;
  /** Each iteration whose prepare reached the handle, in iteration order. */
  iterations: ReadonlyArray<ClosedIteration>;
}

/** What a key's close found: its sessions' streams, each sealed iteration with its lease, and the appends sent. */
export interface ClosedStream {
  sessions: ReadonlyArray<ClosedSessionStream>;
  sealed: ReadonlyArray<{ iteration: number; lease: number }>;
  /** The appends the key sent. */
  appends: number;
}

/**
 * The session's stream carried the reply: the iteration-1 prepare linked it to
 * a handle no other session held first and that replaced none; the handle took
 * content and still shows some of it (a sealed iteration's output or an
 * append), shows every sealed iteration under the lease that sealed it,
 * completely, shows nothing of an unsealed iteration, was sent no take-back
 * in any iteration, took every append and closed cleanly. A take-back rules a
 * session out because Telegram can't take back text already sent as a
 * finished chunk, and the router can't tell whether it was.
 *
 * @public `finishStream` decides each session's coverage with it.
 */
export function isStreamCovered(
  session: ClosedSessionStream,
  stream: Pick<ClosedStream, "sealed" | "appends">,
): boolean {
  const sealedAt = new Map(stream.sealed.map(({ iteration, lease }) => [iteration, lease]));
  return (
    session.openedAtIteration === 1 &&
    !session.replaced &&
    !session.inherited &&
    session.carried &&
    session.closedCleanly &&
    session.appendsTaken === stream.appends &&
    (session.appendsTaken > 0 ||
      session.iterations.some((held) => sealedAt.has(held.iteration) && held.shows)) &&
    stream.sealed.every(({ iteration, lease }) =>
      session.iterations.some(
        (held) => held.iteration === iteration && held.lease === lease && held.complete,
      ),
    ) &&
    session.iterations.every(
      (held) => !held.tookBack && (sealedAt.has(held.iteration) || !held.shows),
    )
  );
}

export interface FencedStreamsDeps {
  adapters: Map<string, AdapterEntry>;
  resolveSessions(ctx: ReplyRouting): Promise<ReadonlyArray<Session>>;
  /** How long one adapter call may take before its handle is quarantined; it bounds a call, not an operation. */
  callDeadlineMs: number;
}

export interface FencedStreams {
  prepareIteration(
    ctx: RoutingContext,
    at: { iteration: number; lease: number },
  ): Promise<Result<IterationStream, StreamClosed>>;
  prepareAppend(ctx: RoutingContext): Promise<Result<AppendStream, StreamClosed>>;
  quietStream(streamKey: string, belowLease: number): void;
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
  /** A push or take-back for the iteration failed on the handle, or found it quarantined. */
  failed: boolean;
  /** The pushes of `lease` for the iteration the handle took. */
  took: number;
}

/** One physical handle and what it took, whichever sessions it serves. */
interface HandleRecord {
  handle: StreamHandle;
  iterations: Map<number, HandleIteration>;
  content: boolean;
  appendsTaken: number;
  /** A call on the handle ran past the deadline: nothing more is sent to it. */
  quarantined: boolean;
}

/** A session's link onto the handle its latest prepare opened. */
interface SessionLink {
  sessionId: string;
  record: HandleRecord;
  openedAt: number | null;
  replaced: boolean;
  inherited: boolean;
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
  records: Map<StreamHandle, HandleRecord>;
  sessions: Map<string, SessionLink>;
  appends: number;
  /** The pushes each lease made for each iteration, by iteration then lease. */
  pushes: Map<number, Map<number, number>>;
  /** The key's handles are quiet until an iteration push at this lease or above; null when they aren't. */
  quietBelow: number | null;
}

/** How a close left one handle: ended cleanly or not, and the media it reports sent (null when that read threw). */
interface HandleEnd {
  clean: boolean;
  media: ReadonlyArray<string> | null;
}

/** How a call on a handle went: it took it, it failed, or the handle is quarantined. */
type HandleCall = { kind: "sent" } | { kind: "failed"; reason: string } | { kind: "quarantined" };

/** How one adapter call ended: with its value, by throwing, or past the deadline. */
type CallOutcome<T> =
  { kind: "settled"; value: T } | { kind: "threw"; reason: string } | { kind: "timed_out" };

export function createFencedStreams(deps: FencedStreamsDeps): FencedStreams {
  const keys = new Map<string, FencedKey>();

  function keyFor(streamKey: string): FencedKey {
    const held = keys.get(streamKey);
    if (held !== undefined) return held;
    const key: FencedKey = {
      status: { kind: "open" },
      queue: Promise.resolve(),
      leases: createLeaseFence(),
      records: new Map(),
      sessions: new Map(),
      appends: 0,
      pushes: new Map(),
      quietBelow: null,
    };
    keys.set(streamKey, key);
    return key;
  }

  /** Move a key that just closed to the newest end, and forget the oldest closed past {@link MAX_CLOSED_KEYS}. */
  function retire(streamKey: string, key: FencedKey): void {
    keys.delete(streamKey);
    keys.set(streamKey, key);
    const closed = [...keys.entries()].filter(([, held]) => isClosed(held.status));
    for (const [oldest] of closed.slice(0, Math.max(0, closed.length - MAX_CLOSED_KEYS))) {
      keys.delete(oldest);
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

  /** Run `call` under the deadline. A call that runs out is abandoned; its late settlement is observed and ignored. */
  async function bounded<T>(call: () => Promise<T>): Promise<CallOutcome<T>> {
    const attempt = Promise.resolve()
      .then(call)
      .then(
        (value): CallOutcome<T> => ({ kind: "settled", value }),
        (e: unknown): CallOutcome<T> => ({ kind: "threw", reason: describeError(e) }),
      );
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<CallOutcome<T>>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timed_out" }), deps.callDeadlineMs);
      timer.unref();
    });
    try {
      return await Promise.race([attempt, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Call the handle unless it is quarantined, quarantining it when the call runs out. */
  async function callHandle(
    record: HandleRecord,
    call: (handle: StreamHandle) => Promise<Result<void, string>>,
  ): Promise<HandleCall> {
    if (record.quarantined) return { kind: "quarantined" };
    const outcome = await bounded(() => call(record.handle));
    return match(outcome)
      .returnType<HandleCall>()
      .with({ kind: "settled" }, ({ value }) =>
        value.match(
          (): HandleCall => ({ kind: "sent" }),
          (reason): HandleCall => ({ kind: "failed", reason }),
        ),
      )
      .with({ kind: "threw" }, ({ reason }) => ({ kind: "failed", reason }))
      .with({ kind: "timed_out" }, () => {
        record.quarantined = true;
        logger.warn({ deadlineMs: deps.callDeadlineMs }, "fenced stream: handle quarantined");
        return { kind: "quarantined" };
      })
      .exhaustive();
  }

  /**
   * Link each streaming session to its handle under the key, checking before
   * each open that the key is still open. A handle opened is recorded on the
   * key at once, so a close ends it. A session whose open throws or runs out
   * is left unlinked, so it reads uncovered.
   */
  async function openLinks(
    key: FencedKey,
    ctx: RoutingContext,
    openedAt: number | null,
  ): Promise<Result<ReadonlyArray<SessionLink>, StreamClosed>> {
    const sessions = await deps.resolveSessions(ctx);
    const links: SessionLink[] = [];
    for (const session of sessions) {
      const entry = deps.adapters.get(session.channelId);
      if (entry === undefined || !isStreamingAdapter(entry.adapter)) continue;
      const adapter = entry.adapter;
      if (!isOpen(key.status)) return err(CLOSED);
      const opened = await bounded(() =>
        adapter.openStream(
          session.platformAddress,
          ctx.streamKey,
          ctx.streamOpts,
          ctx.conversationId,
        ),
      );
      const handle = match(opened)
        .with({ kind: "settled" }, ({ value }) => value)
        .with({ kind: "threw" }, { kind: "timed_out" }, (failed) => {
          logger.warn({ sessionId: session.id, outcome: failed.kind }, "fenced openStream failed");
          return null;
        })
        .exhaustive();
      if (handle === null) continue;
      links.push(link(key, session.id, handle, openedAt));
    }
    return ok(links);
  }

  function link(
    key: FencedKey,
    sessionId: string,
    handle: StreamHandle,
    openedAt: number | null,
  ): SessionLink {
    const held = key.records.get(handle);
    const record: HandleRecord = held ?? {
      handle,
      iterations: new Map(),
      content: false,
      appendsTaken: 0,
      quarantined: false,
    };
    key.records.set(handle, record);
    if (held === undefined && key.quietBelow !== null) setQuiet(record, true);
    const prior = key.sessions.get(sessionId);
    if (prior !== undefined && prior.record === record) return prior;
    const linked: SessionLink = {
      sessionId,
      record,
      openedAt,
      replaced: prior !== undefined,
      inherited: held !== undefined,
    };
    key.sessions.set(sessionId, linked);
    return linked;
  }

  /** The sessions linked to `record` now; a handle a push reaches has at least one. */
  function sessionsOf(key: FencedKey, record: HandleRecord): ReadonlyArray<string> {
    const linked = [...key.sessions.values()]
      .filter((held) => held.record === record)
      .map(({ sessionId }) => sessionId);
    if (linked.length === 0) throw new Error("fenced stream: a pushed handle has no session");
    return linked;
  }

  /** The distinct handles of `links` whose session is still linked through them. */
  function current(key: FencedKey, links: ReadonlyArray<SessionLink>): ReadonlyArray<HandleRecord> {
    return [
      ...new Set(
        links
          .filter((held) => key.sessions.get(held.sessionId) === held)
          .map(({ record }) => record),
      ),
    ];
  }

  /** Send the handle the take-back it owes for `iteration`, if any. */
  async function takeBack(record: HandleRecord, iteration: number): Promise<HandleCall> {
    const held = record.iterations.get(iteration);
    const retract = held === undefined ? null : retractionOf(held.owed);
    if (held === undefined || retract === null) return { kind: "sent" };
    const sent = await callHandle(record, (handle) => handle.push(retract));
    match(sent)
      .with({ kind: "sent" }, () => {
        held.owed = EMPTY_LEDGER;
        held.tookBack = true;
      })
      .with({ kind: P.union("failed", "quarantined") }, () => {
        held.failed = true;
      })
      .exhaustive();
    return sent;
  }

  /** Send every handle the key holds, replaced ones included, the take-back it owes for `iteration`. */
  async function takeBackAll(key: FencedKey, iteration: number): Promise<void> {
    await Promise.all([...key.records.values()].map((record) => takeBack(record, iteration)));
  }

  /**
   * Owe back, on every handle the key holds, what it shows of `iteration`, and
   * send each the take-back it owes; collect the failures of the handles a
   * session is still linked to.
   */
  async function takeBackIteration(
    key: FencedKey,
    iteration: number,
  ): Promise<Result<void, StreamDeliveryError>> {
    const failures = await Promise.all(
      [...key.records.values()].map(async (record): Promise<ReadonlyArray<StreamFailure>> => {
        const held = record.iterations.get(iteration);
        if (held === undefined) return [];
        held.owed = joined(held.owed, held.shown);
        held.shown = EMPTY_LEDGER;
        const sent = await takeBack(record, iteration);
        return match(sent)
          .returnType<ReadonlyArray<StreamFailure>>()
          .with({ kind: "failed" }, ({ reason }) =>
            [...key.sessions.values()]
              .filter((linked) => linked.record === record)
              .map(({ sessionId }) => ({ sessionId, reason })),
          )
          .with({ kind: P.union("sent", "quarantined") }, () => [])
          .exhaustive();
      }),
    );
    const failed = failures.flat();
    return failed.length === 0 ? ok(undefined) : err({ failures: failed });
  }

  /** Push `event` to each handle once, recording on each what it took, and collect the failures. */
  async function pushEach(
    key: FencedKey,
    links: ReadonlyArray<SessionLink>,
    event: StreamEvent,
    iteration: number | null,
  ): Promise<Result<void, StreamDeliveryError>> {
    const targets = current(key, links);
    const failures = await Promise.all(
      targets.map(async (record): Promise<ReadonlyArray<StreamFailure>> => {
        const held = iteration === null ? undefined : record.iterations.get(iteration);
        const failedOn = (reason: string): ReadonlyArray<StreamFailure> =>
          sessionsOf(key, record).map((sessionId) => ({ sessionId, reason }));
        const back: HandleCall =
          iteration === null ? { kind: "sent" } : await takeBack(record, iteration);
        const sent = await match(back)
          .returnType<Promise<HandleCall>>()
          .with({ kind: "sent" }, () => callHandle(record, (handle) => handle.push(event)))
          .with({ kind: P.union("failed", "quarantined") }, async (skipped) => skipped)
          .exhaustive();
        return match(sent)
          .returnType<ReadonlyArray<StreamFailure>>()
          .with({ kind: "sent" }, () => {
            if (held !== undefined) {
              held.shown = shown(held.shown, event);
              held.took += 1;
            }
            if (iteration === null) record.appendsTaken += 1;
            if (isReplyContent(event)) record.content = true;
            return [];
          })
          .with({ kind: "failed" }, ({ reason }) => {
            if (held !== undefined) held.failed = true;
            return failedOn(reason);
          })
          .with({ kind: "quarantined" }, () => {
            if (held !== undefined) held.failed = true;
            return [];
          })
          .exhaustive();
      }),
    );
    const failed = failures.flat();
    return failed.length === 0 ? ok(undefined) : err({ failures: failed });
  }

  function iterationStream(
    key: FencedKey,
    iteration: number,
    lease: number,
    links: ReadonlyArray<SessionLink>,
  ): IterationStream {
    return {
      push: (event) =>
        serial(key, async () => {
          if (!isOpen(key.status) || !key.leases.isCurrent(iteration, lease)) return ok(undefined);
          const made = key.pushes.get(iteration) ?? new Map<number, number>();
          made.set(lease, (made.get(lease) ?? 0) + 1);
          key.pushes.set(iteration, made);
          if (key.quietBelow !== null && lease >= key.quietBelow) {
            key.quietBelow = null;
            for (const record of key.records.values()) setQuiet(record, false);
          }
          return pushEach(key, links, event, iteration);
        }),
      seal: () =>
        serial(key, async (): Promise<SealOutcome | StreamClosed> => {
          if (!isOpen(key.status)) return CLOSED;
          const outcome = key.leases.seal(iteration, lease);
          await match(outcome)
            .with({ kind: "sealed" }, () => takeBackAll(key, iteration))
            .with({ kind: "stale" }, { kind: "not_opened" }, async () => undefined)
            .exhaustive();
          return outcome;
        }),
    };
  }

  /**
   * `lease` took over `iteration`: what each handle the key holds was shown
   * under the leases it supersedes is owed back. A handle this prepare reaches
   * moves to `lease` and counts the pushes of `lease` it takes from here; one
   * it doesn't keeps the superseded lease, so it reads uncovered.
   */
  function enterLease(
    key: FencedKey,
    iteration: number,
    lease: number,
    links: ReadonlyArray<SessionLink>,
  ): void {
    for (const record of key.records.values()) {
      const held = record.iterations.get(iteration);
      if (held === undefined || held.lease >= lease) continue;
      held.owed = joined(held.owed, held.shown);
      held.shown = EMPTY_LEDGER;
    }
    for (const { record } of links) {
      const held = record.iterations.get(iteration);
      if (held === undefined) {
        record.iterations.set(iteration, {
          lease,
          shown: EMPTY_LEDGER,
          owed: EMPTY_LEDGER,
          tookBack: false,
          failed: false,
          took: 0,
        });
      } else if (held.lease < lease) {
        held.lease = lease;
        held.took = 0;
      }
    }
  }

  /**
   * End every handle the key holds once, replaced ones included, each under the
   * deadline. A quarantined handle is sent the ending without the close waiting
   * for it, and reads uncovered, as does one whose ending or media read fails.
   */
  async function endKey(key: FencedKey, ending: StreamEnding): Promise<ClosedStream> {
    const end = (handle: StreamHandle) =>
      match(ending)
        .with({ kind: "finish" }, () => handle.finish())
        .with({ kind: "abort" }, ({ error }) => handle.abort(error))
        .exhaustive();
    const ended = new Map(
      await Promise.all(
        [...key.records.values()].map(async (record): Promise<[HandleRecord, HandleEnd]> => {
          if (record.quarantined) {
            endQuarantined(record, end);
            return [record, { clean: false, media: [] }];
          }
          const closed = await callHandle(record, end);
          const clean = match(closed)
            .with({ kind: "sent" }, () => true)
            .with({ kind: P.union("failed", "quarantined") }, () => false)
            .exhaustive();
          return [record, { clean, media: mediaOf(record) }];
        }),
      ),
    );
    return {
      sessions: [...key.sessions.values()].map((linked) => {
        const { record } = linked;
        const end = ended.get(record);
        return {
          sessionId: linked.sessionId,
          openedAtIteration: linked.openedAt,
          replaced: linked.replaced,
          inherited: linked.inherited,
          carried: record.content,
          closedCleanly: (end?.clean ?? false) && end?.media !== null,
          mediaSent: end?.media ?? [],
          appendsTaken: record.appendsTaken,
          iterations: [...record.iterations.entries()]
            .map(([iteration, held]) => ({
              iteration,
              lease: held.lease,
              shows: retractionOf(joined(held.owed, held.shown)) !== null,
              complete:
                !held.failed &&
                held.took === (key.pushes.get(iteration)?.get(held.lease) ?? 0) &&
                retractionOf(held.owed) === null,
              tookBack: held.tookBack,
            }))
            .sort((a, b) => a.iteration - b.iteration),
        };
      }),
      sealed: key.leases.sealed(),
      appends: key.appends,
    };
  }

  return {
    async prepareIteration(ctx, { iteration, lease }) {
      const key = keyFor(ctx.streamKey);
      return serial(key, async () => {
        if (!isOpen(key.status)) return err(CLOSED);
        return match(key.leases.consider(iteration, lease))
          .returnType<Promise<Result<IterationStream, StreamClosed>>>()
          .with({ kind: "superseded" }, async () => ok(iterationStream(key, iteration, lease, [])))
          .with({ kind: P.union("first", "current", "took_over") }, async () => {
            const opened = await openLinks(key, ctx, iteration);
            if (opened.isErr()) return err(opened.error);
            if (!isOpen(key.status)) return err(CLOSED);
            key.leases.take(iteration, lease);
            enterLease(key, iteration, lease, opened.value);
            await takeBackAll(key, iteration);
            return ok(iterationStream(key, iteration, lease, opened.value));
          })
          .exhaustive();
      });
    },

    async prepareAppend(ctx) {
      const key = keyFor(ctx.streamKey);
      return serial(key, async () => {
        if (!isOpen(key.status)) return err(CLOSED);
        const opened = await openLinks(key, ctx, null);
        if (!isOpen(key.status)) return err(CLOSED);
        return opened.map(
          (links): AppendStream => ({
            push: (event) =>
              serial(key, async () => {
                if (!isOpen(key.status)) return ok(undefined);
                key.appends += 1;
                return pushEach(key, links, event, null);
              }),
            takeBack: (iteration) =>
              serial(key, async () => {
                if (!isOpen(key.status)) return ok(undefined);
                return takeBackIteration(key, iteration);
              }),
          }),
        );
      });
    },

    quietStream(streamKey, belowLease) {
      const key = keyFor(streamKey);
      if (!isOpen(key.status)) return;
      const leases = [...key.pushes.values()].flatMap((made) => [...made.keys()]);
      if (leases.some((lease) => lease >= belowLease)) return;
      key.quietBelow = Math.max(key.quietBelow ?? belowLease, belowLease);
      for (const record of key.records.values()) setQuiet(record, true);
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
          retire(streamKey, key);
          return structuredClone(closed);
        })
        .exhaustive();
    },
  };
}

/**
 * Send a quarantined handle its ending and move on: the ending stops its
 * background work (a typing indicator, the adapter's hold on it); its outcome
 * is logged and changes nothing in the report.
 */
function endQuarantined(
  record: HandleRecord,
  end: (handle: StreamHandle) => Promise<Result<void, string>>,
): void {
  const settled = (outcome: string) =>
    logger.info({ outcome }, "fenced stream: quarantined handle ended");
  try {
    end(record.handle).then(
      (result) => settled(result.isOk() ? "ok" : "failed"),
      () => settled("threw"),
    );
  } catch {
    settled("threw");
  }
}

/** Quiet the handle or lift it. One that throws, a bug in its adapter, is logged and keeps the others going. */
function setQuiet(record: HandleRecord, quiet: boolean): void {
  try {
    record.handle.setQuiet(quiet);
  } catch (e) {
    const errorName = e instanceof Error ? e.name : typeof e;
    logger.warn({ quiet, errorName }, "fenced stream: setQuiet threw");
  }
}

/** The media the handle reports sent; null when reading them throws. */
function mediaOf(record: HandleRecord): ReadonlyArray<string> | null {
  try {
    return [...record.handle.sentMedia()];
  } catch (e) {
    logger.warn({ err: describeError(e) }, "fenced stream: sentMedia threw");
    return null;
  }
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
