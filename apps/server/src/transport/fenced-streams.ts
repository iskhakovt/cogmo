/**
 * A stream key's fenced streams in one process (design/turn-workflow.md →
 * Streaming and delivery). The turn workflow's activities push through them:
 * `llmIteration` under its iteration and lease, the appends after a seal
 * without one. Every operation on a key runs one at a time, in arrival order,
 * so each sees the settled effect of the one before; a close takes effect when
 * it is called, so an operation queued before it finds the key closing and
 * sends nothing. What a handle was shown is recorded per physical handle and
 * iteration once the handle took it; sessions link onto handles, and an
 * adapter may hand two sessions one handle. A lease that takes over an
 * iteration takes back, on each handle, what that handle was shown under the
 * leases it superseded. Every adapter call runs under a deadline: a handle
 * whose call runs out is quarantined and sent nothing more.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { StreamEvent } from "../llm/types.js";
import { logger } from "../logger.js";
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
  /** The lease whose pushes the handle shows for the iteration. */
  lease: number;
  /** The handle shows output for the iteration, or is still owed its take-back. */
  shows: boolean;
  /** Every push to the handle for the iteration, and every take-back it owed, went through. */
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
 * content, shows every sealed iteration under the lease that sealed it,
 * completely and with nothing taken back, shows nothing of an unsealed
 * iteration, took every append and closed cleanly. A take-back rules a session
 * out because Telegram can't take back text already sent as a finished chunk,
 * and the router can't tell whether it was.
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
    stream.sealed.every(({ iteration, lease }) =>
      session.iterations.some(
        (held) =>
          held.iteration === iteration && held.lease === lease && held.complete && !held.tookBack,
      ),
    ) &&
    session.iterations.every((held) => sealedAt.has(held.iteration) || !held.shows)
  );
}

export interface FencedStreamsDeps {
  adapters: Map<string, AdapterEntry>;
  resolveSessions(ctx: ReplyRouting): Promise<ReadonlyArray<Session>>;
  /** How long one adapter call may take before its handle is quarantined. */
  callDeadlineMs: number;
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
}

/** How a close left one handle: ended cleanly or not, and the media it reports sent (null when that read threw). */
interface HandleEnd {
  clean: boolean;
  media: ReadonlyArray<string> | null;
}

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
    });
    const outcome = await Promise.race([attempt, expired]);
    clearTimeout(timer);
    return outcome;
  }

  /** Call the handle unless it is quarantined, quarantining it when the call runs out. */
  async function callHandle(
    record: HandleRecord,
    call: (handle: StreamHandle) => Promise<Result<void, string>>,
  ): Promise<Result<void, string>> {
    if (record.quarantined) return err("quarantined after a call ran past its deadline");
    const outcome = await bounded(() => call(record.handle));
    return match(outcome)
      .returnType<Result<void, string>>()
      .with({ kind: "settled" }, ({ value }) => value)
      .with({ kind: "threw" }, ({ reason }) => err(reason))
      .with({ kind: "timed_out" }, () => {
        record.quarantined = true;
        return err(`call ran past ${deps.callDeadlineMs}ms`);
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
        adapter.openStream(session.platformAddress, ctx.streamKey, ctx.streamOpts),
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

  /** The distinct handles the key's sessions are linked to now. */
  function linkedRecords(key: FencedKey): ReadonlyArray<HandleRecord> {
    return [...new Set([...key.sessions.values()].map(({ record }) => record))];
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
  async function takeBack(record: HandleRecord, iteration: number): Promise<Result<void, string>> {
    const held = record.iterations.get(iteration);
    const retract = held === undefined ? null : retractionOf(held.owed);
    if (held === undefined || retract === null) return ok(undefined);
    const sent = await callHandle(record, (handle) => handle.push(retract));
    if (sent.isOk()) {
      held.owed = EMPTY_LEDGER;
      held.tookBack = true;
    } else {
      held.failed = true;
    }
    return sent;
  }

  function takeBackAll(key: FencedKey, iteration: number): Promise<unknown> {
    return Promise.all(linkedRecords(key).map((record) => takeBack(record, iteration)));
  }

  /** Push `event` to each handle once, recording on each what it took, and collect the failures. */
  async function pushEach(
    key: FencedKey,
    links: ReadonlyArray<SessionLink>,
    event: StreamEvent,
    iteration: number | null,
  ): Promise<Result<void, StreamDeliveryError>> {
    const targets = current(key, links);
    const sessionOf = (record: HandleRecord) =>
      links.find((held) => held.record === record)?.sessionId ?? "";
    const failures = await Promise.all(
      targets.map(async (record): Promise<StreamFailure | null> => {
        const held = iteration === null ? undefined : record.iterations.get(iteration);
        if (iteration !== null) {
          const back = await takeBack(record, iteration);
          if (back.isErr()) return { sessionId: sessionOf(record), reason: back.error };
        }
        const sent = await callHandle(record, (handle) => handle.push(event));
        if (sent.isErr()) {
          if (held !== undefined) held.failed = true;
          return { sessionId: sessionOf(record), reason: sent.error };
        }
        if (held !== undefined) held.shown = shown(held.shown, event);
        if (iteration === null) record.appendsTaken += 1;
        if (isReplyContent(event)) record.content = true;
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
    links: ReadonlyArray<SessionLink>,
  ): IterationStream {
    return {
      push: (event) =>
        serial(key, async () => {
          if (!isOpen(key.status) || !key.leases.isCurrent(iteration, lease)) return ok(undefined);
          return pushEach(key, links, event, iteration);
        }),
      seal: () =>
        serial(key, async () => {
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
   * `lease` took over `iteration`: what each linked handle was shown under the
   * leases it supersedes is owed back. A handle this prepare reaches moves to
   * `lease`; one it doesn't keeps the superseded lease, so it reads uncovered.
   */
  function enterLease(
    key: FencedKey,
    iteration: number,
    lease: number,
    links: ReadonlyArray<SessionLink>,
  ): void {
    for (const record of linkedRecords(key)) {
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
        });
      } else if (held.lease < lease) {
        held.lease = lease;
      }
    }
  }

  /** End each linked handle once, each under the deadline; a handle whose ending or media read fails reads uncovered. */
  async function endKey(key: FencedKey, ending: StreamEnding): Promise<ClosedStream> {
    const records = linkedRecords(key);
    const ended = new Map(
      await Promise.all(
        records.map(async (record) => {
          const closed = await callHandle(record, (handle) =>
            match(ending)
              .with({ kind: "finish" }, () => handle.finish())
              .with({ kind: "abort" }, ({ error }) => handle.abort(error))
              .exhaustive(),
          );
          const end: [HandleRecord, HandleEnd] = [
            record,
            { clean: closed.isOk(), media: mediaOf(record) },
          ];
          return end;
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
              complete: !held.failed && retractionOf(held.owed) === null,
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
        return opened.map(
          (links): AppendStream => ({
            push: (event) =>
              serial(key, async () => {
                if (!isOpen(key.status)) return ok(undefined);
                key.appends += 1;
                return pushEach(key, links, event, null);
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
          retire(streamKey, key);
          return structuredClone(closed);
        })
        .exhaustive();
    },
  };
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
