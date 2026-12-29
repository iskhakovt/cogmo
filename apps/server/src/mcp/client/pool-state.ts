import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { describeMcpPoolError, type McpPoolError } from "../errors.js";
import type { McpConnection } from "./client.js";

/**
 * One MCP server's entry in the connection pool, as a pure state machine: the
 * server's health, its open sessions by {@link SessionKey}, and the connections
 * of sessions the server has ended while calls hold them. `transition`
 * takes every event in every state and returns the next entry and the effects
 * to carry out; `McpConnectionPool` feeds it, supplying the controller a
 * connect runs under, and carries them out. No entry (`undefined`) is a
 * healthy server with nothing open. See `design/integrations/mcp.md` →
 * Connection pool.
 *
 * ```
 *  session   (none) ─get─► connecting ─spawned─► live
 *            connecting ─spawn_failed─► (none)
 *            live ─transport_closed · session_ended · idle · another key's get at the cap─► (none)
 *            connecting · live ─evict · pool_closed─► (none)
 *            live under a symbol key ─released─► (none)
 *
 *  ended     (none) ─session_ended─► held by its calls
 *            held ─last released · evict · pool_closed─► (none)
 *
 *  health    ok ─MAX_CONNECT_ATTEMPTS failed connects in a row─► unhealthy
 *            unhealthy ─reset · a connect already in flight succeeds─► ok
 * ```
 *
 * Invariants the table enforces:
 *  - a session is handed only to `get`s of its own key;
 *  - only `get` starts a connect, for a key with no session, so a key has at
 *    most one in flight;
 *  - a connection a connect yields becomes its key's live session, or is
 *    closed on arrival;
 *  - a live connection is closed as it leaves the entry, by the connect that
 *    replaces it at the cap, unless its own transport closing is why it left;
 *    one whose session the server ended leaves once its last call lets go;
 *  - neither idling nor the cap closes a session with a call in flight;
 *  - every waiter is settled exactly once;
 *  - a session's controller is aborted when the session leaves, except when
 *    its connect failed.
 */

/** Connects in a row before a server is `unhealthy`: the first, and one more. */
export const MAX_CONNECT_ATTEMPTS = 2;

/**
 * Whose session it is: a conversation's, by its id, or one caller's alone, by
 * a symbol only that caller holds. A symbol's session closes on release.
 */
export type SessionKey = string | symbol;

/** A caller waiting for its session's connection. */
export type Waiter = (result: Result<McpConnection, McpPoolError>) => void;

export type Health =
  /** The last `failedAttempts` connects in a row failed. */
  | { readonly kind: "ok"; readonly failedAttempts: number }
  /**
   * `MAX_CONNECT_ATTEMPTS` connects in a row failed: no new session opens
   * until a `reset`. Live sessions keep serving.
   */
  | { readonly kind: "unhealthy"; readonly lastError: string };

export type Session =
  /**
   * A connect is in flight; aborting `abort` abandons it. `startedUnder` is
   * the server's health when it started: its failure counts only while that
   * is still the health, so connects that fail together count once.
   */
  | {
      kind: "connecting";
      abort: AbortController;
      startedUnder: Health;
      waiters: ReadonlyArray<Waiter>;
    }
  /**
   * `abort` is the controller its connect ran under, which the runner ignores
   * once it has yielded the connection. Aborting it ends the watch on
   * `connection`: its close subscription and idle timer. `calls` counts the
   * callers holding it.
   */
  | {
      kind: "live";
      connection: McpConnection;
      abort: AbortController;
      calls: number;
      lastUsedAt: number;
    };

export interface ServerEntry {
  readonly health: Health;
  readonly sessions: ReadonlyMap<SessionKey, Session>;
  /**
   * The connections of sessions the server ended, with how many calls still
   * hold each: closing one sooner would leave its other calls not knowing
   * whether they ran. No call is given one, and none counts toward the cap.
   */
  readonly ended: ReadonlyMap<McpConnection, number>;
}

type LiveSession = Extract<Session, { kind: "live" }>;

export type PoolEvent =
  /**
   * A caller wants `key`'s session; `at` is when, in epoch ms. `abort` is a
   * fresh controller for the connect this call starts, if it starts one, and
   * `maxSessions` the most sessions the server may have open.
   */
  | {
      type: "get";
      key: SessionKey;
      waiter: Waiter;
      at: number;
      abort: AbortController;
      maxSessions: number;
    }
  /** A caller that was handed `connection` is done with it. */
  | { type: "released"; key: SessionKey; connection: McpConnection; at: number }
  /** The connect running under `signal` yielded `connection`. */
  | {
      type: "spawned";
      key: SessionKey;
      signal: AbortSignal;
      connection: McpConnection;
      at: number;
    }
  /**
   * The connect running under `signal` failed. `spent` when it reached the
   * runner: one that failed looking up the server spawned nothing.
   */
  | {
      type: "spawn_failed";
      key: SessionKey;
      signal: AbortSignal;
      failure: McpPoolError;
      spent: boolean;
    }
  | { type: "transport_closed"; key: SessionKey; connection: McpConnection }
  /** The server told a call holding `connection` that it has ended the session. */
  | { type: "session_ended"; key: SessionKey; connection: McpConnection }
  /** The server was removed. */
  | { type: "evict" }
  /** The operator asked to retry an unhealthy server. */
  | { type: "reset" }
  /** `connection`'s idle timer fired at `at`: `idleMs` unused is idled out. */
  | { type: "idle"; key: SessionKey; connection: McpConnection; at: number; idleMs: number }
  | { type: "pool_closed" };

export type PoolEffect =
  /**
   * Connect under `signal`, once `replaces`, the connection whose place it
   * takes, is closed; the outcome comes back as `spawned` or `spawn_failed`,
   * or not at all if `signal` aborted before that close was done.
   */
  | {
      type: "connect";
      key: SessionKey;
      signal: AbortSignal;
      replaces: McpConnection | undefined;
    }
  /** Abandon a connect, or end a live connection's watch. */
  | { type: "abort"; controller: AbortController }
  | { type: "settle"; waiters: ReadonlyArray<Waiter>; result: Result<McpConnection, McpPoolError> }
  | { type: "close"; connection: McpConnection }
  /**
   * Until `signal` aborts, report `connection`'s transport closing, and arm
   * its idle timer for the full idle period.
   */
  | { type: "watch"; key: SessionKey; connection: McpConnection; signal: AbortSignal }
  /** Re-arm `connection`'s idle timer for `delayMs`, until `signal` aborts. */
  | {
      type: "arm_idle";
      key: SessionKey;
      connection: McpConnection;
      signal: AbortSignal;
      delayMs: number;
    }
  | { type: "record_connected" }
  | { type: "record_error"; message: string }
  /** A debug log line. */
  | { type: "log"; message: string };

export interface Transition {
  entry: ServerEntry | undefined;
  effects: ReadonlyArray<PoolEffect>;
}

/** A new object each time: a connect from before it no longer counts ({@link Session}). */
function healthy(): Health {
  return { kind: "ok", failedAttempts: 0 };
}

function nothingOpen(): ServerEntry {
  return { health: healthy(), sessions: new Map(), ended: new Map() };
}

/** Take in an event: the next entry and its effects. */
export function transition(current: ServerEntry | undefined, event: PoolEvent): Transition {
  const entry = current ?? nothingOpen();
  return match<PoolEvent, Transition>(event)
    .with({ type: "get" }, (e) => onGet(entry, e))
    .with({ type: "released" }, (e) => onReleased(entry, e))
    .with({ type: "spawned" }, (e) => onSpawned(entry, e))
    .with({ type: "spawn_failed" }, (e) => onSpawnFailed(entry, e))
    .with({ type: "transport_closed" }, (e) => onTransportClosed(entry, e))
    .with({ type: "session_ended" }, (e) => onSessionEnded(entry, e))
    .with({ type: "evict" }, () => endAll(entry, "evicted"))
    .with({ type: "reset" }, () => onReset(entry))
    .with({ type: "idle" }, (e) => onIdle(entry, e))
    .with({ type: "pool_closed" }, () => endAll(entry, "pool_closed"))
    .exhaustive();
}

function onGet(entry: ServerEntry, event: Extract<PoolEvent, { type: "get" }>): Transition {
  const { key, waiter, at } = event;
  return match<Session | undefined, Transition>(entry.sessions.get(key))
    .with(undefined, () =>
      match<Health, Transition>(entry.health)
        .with({ kind: "ok" }, (health) => open(entry, health, event))
        .with({ kind: "unhealthy" }, ({ lastError }) =>
          step(entry, [settle([waiter], err({ code: "server_unhealthy", lastError }))]),
        )
        .exhaustive(),
    )
    .with({ kind: "connecting" }, (s) =>
      step(withSession(entry, key, { ...s, waiters: [...s.waiters, waiter] }), []),
    )
    .with({ kind: "live" }, (s) =>
      step(withSession(entry, key, { ...s, calls: s.calls + 1, lastUsedAt: at }), [
        settle([waiter], ok(s.connection)),
      ]),
    )
    .exhaustive();
}

/**
 * Start a connect for a key with no session, on a healthy server. At the cap it takes the place of
 * the least recently used session no call holds; with none, the caller fails.
 */
function open(
  entry: ServerEntry,
  health: Health,
  { key, waiter, abort, maxSessions }: Extract<PoolEvent, { type: "get" }>,
): Transition {
  const connecting: Session = {
    kind: "connecting",
    abort,
    startedUnder: health,
    waiters: [waiter],
  };
  const connect = (replaces: McpConnection | undefined): PoolEffect => ({
    type: "connect",
    key,
    signal: abort.signal,
    replaces,
  });
  if (entry.sessions.size < maxSessions) {
    return step(withSession(entry, key, connecting), [connect(undefined)]);
  }
  const spare = leastRecentlyUsed(entry);
  if (spare === undefined) {
    return step(entry, [settle([waiter], err({ code: "at_capacity", maxSessions }))]);
  }
  return step(withSession(withoutSession(entry, spare.key), key, connecting), [
    abortEffect(spare.session.abort),
    logEffect("closing the least recently used MCP session to stay within the limit"),
    connect(spare.session.connection),
  ]);
}

function leastRecentlyUsed(
  entry: ServerEntry,
): { key: SessionKey; session: LiveSession } | undefined {
  const unused = [...entry.sessions].flatMap(([key, session]) =>
    session.kind === "live" && session.calls === 0 ? [{ key, session }] : [],
  );
  return R.firstBy(unused, ({ session }) => session.lastUsedAt);
}

/**
 * A caller let go of its connection; one that has left the entry is ignored.
 * The last to let go of an ended session's closes it.
 */
function onReleased(
  entry: ServerEntry,
  { key, connection, at }: Extract<PoolEvent, { type: "released" }>,
): Transition {
  const holding = entry.ended.get(connection);
  if (holding !== undefined) {
    const ended = new Map(entry.ended);
    if (holding > 1) return step({ ...entry, ended: ended.set(connection, holding - 1) }, []);
    ended.delete(connection);
    return step({ ...entry, ended }, [{ type: "close", connection }]);
  }
  const session = liveOn(entry, key, connection);
  if (session === undefined) return step(entry, []);
  if (typeof key === "symbol") return step(withoutSession(entry, key), closeLive(session));
  return step(
    withSession(entry, key, { ...session, calls: session.calls - 1, lastUsedAt: at }),
    [],
  );
}

/** A connection from any connect but the session's own was abandoned: close it. */
function onSpawned(
  entry: ServerEntry,
  { key, signal, connection, at }: Extract<PoolEvent, { type: "spawned" }>,
): Transition {
  const session = connectingUnder(entry, key, signal);
  if (session === undefined) {
    return step(entry, [
      { type: "close", connection },
      logEffect("closing a connection from an abandoned connect"),
    ]);
  }
  const { abort, waiters } = session;
  const live: Session = {
    kind: "live",
    connection,
    abort,
    calls: waiters.length,
    lastUsedAt: at,
  };
  return step(withSession({ ...entry, health: healthy() }, key, live), [
    settle(waiters, ok(connection)),
    { type: "watch", key, connection, signal },
    { type: "record_connected" },
  ]);
}

/**
 * The session's own connect failed, which ends the session. One that never
 * reached the runner spends no attempt; the last attempt failing makes the
 * server unhealthy. An abandoned connect's failure changes nothing.
 */
function onSpawnFailed(
  entry: ServerEntry,
  { key, signal, failure, spent }: Extract<PoolEvent, { type: "spawn_failed" }>,
): Transition {
  const session = connectingUnder(entry, key, signal);
  if (session === undefined) return step(entry, []);
  const failed = settle(session.waiters, err(failure));
  const rest = withoutSession(entry, key);
  if (!spent) return step(rest, [failed]);
  const message = describeMcpPoolError(failure);
  const health =
    session.startedUnder === entry.health ? afterFailure(entry.health, message) : entry.health;
  return step({ ...rest, health }, [failed, { type: "record_error", message }]);
}

function afterFailure(health: Health, lastError: string): Health {
  return match<Health, Health>(health)
    .with({ kind: "ok" }, ({ failedAttempts }) =>
      failedAttempts + 1 >= MAX_CONNECT_ATTEMPTS
        ? { kind: "unhealthy", lastError }
        : { kind: "ok", failedAttempts: failedAttempts + 1 },
    )
    .with({ kind: "unhealthy" }, (h) => h)
    .exhaustive();
}

/** Only the session's own live connection's transport closing counts. */
function onTransportClosed(
  entry: ServerEntry,
  { key, connection }: Extract<PoolEvent, { type: "transport_closed" }>,
): Transition {
  const session = liveOn(entry, key, connection);
  if (session === undefined) return step(entry, []);
  return step(withoutSession(entry, key), [abortEffect(session.abort)]);
}

/**
 * The session leaves, so the key's next `get` connects; its connection stays
 * for the calls holding it, the one that found out included. A second call to
 * find out changes nothing, whatever session the key has by then.
 */
function onSessionEnded(
  entry: ServerEntry,
  { key, connection }: Extract<PoolEvent, { type: "session_ended" }>,
): Transition {
  const session = liveOn(entry, key, connection);
  if (session === undefined) return step(entry, []);
  const ended = new Map(entry.ended).set(connection, session.calls);
  return step({ ...withoutSession(entry, key), ended }, [
    abortEffect(session.abort),
    logEffect("the MCP server has ended a session"),
  ]);
}

function onReset(entry: ServerEntry): Transition {
  return match<Health, Transition>(entry.health)
    .with({ kind: "unhealthy" }, () => step({ ...entry, health: healthy() }, []))
    .with({ kind: "ok" }, () => step(entry, []))
    .exhaustive();
}

/**
 * A live connection's idle timer fired. Used within `idleMs`, or in use now,
 * it re-arms for the rest of its idle period; a timer for a connection that
 * has left the entry is stale.
 */
function onIdle(
  entry: ServerEntry,
  { key, connection, at, idleMs }: Extract<PoolEvent, { type: "idle" }>,
): Transition {
  const session = liveOn(entry, key, connection);
  if (session === undefined) return step(entry, []);
  const usedAt = session.calls > 0 ? at : session.lastUsedAt;
  const delayMs = usedAt + idleMs - at;
  if (delayMs > 0) {
    return step(entry, [
      { type: "arm_idle", key, connection, signal: session.abort.signal, delayMs },
    ]);
  }
  return step(withoutSession(entry, key), [
    ...closeLive(session),
    logEffect("closing an idle MCP connection"),
  ]);
}

/**
 * Forget the entry: every in-flight connect is aborted and its waiters fail
 * with `code`; every live connection, and every ended session's, is closed.
 */
function endAll(entry: ServerEntry, code: "evicted" | "pool_closed"): Transition {
  const effects = [...entry.sessions.values()].flatMap((session) =>
    match<Session, ReadonlyArray<PoolEffect>>(session)
      .with({ kind: "connecting" }, (s) => [abortEffect(s.abort), settle(s.waiters, err({ code }))])
      .with({ kind: "live" }, closeLive)
      .exhaustive(),
  );
  const closes = [...entry.ended.keys()].map(
    (connection): PoolEffect => ({ type: "close", connection }),
  );
  return step(nothingOpen(), [...effects, ...closes]);
}

// --- helpers ---

/** `key`'s session while its connect runs under `signal`. */
function connectingUnder(entry: ServerEntry, key: SessionKey, signal: AbortSignal) {
  return match(entry.sessions.get(key))
    .with({ kind: "connecting" }, (s) => (s.abort.signal === signal ? s : undefined))
    .with(P.union(undefined, { kind: "live" }), () => undefined)
    .exhaustive();
}

/** `key`'s session while `connection` is its live one. */
function liveOn(entry: ServerEntry, key: SessionKey, connection: McpConnection) {
  return match(entry.sessions.get(key))
    .with({ kind: "live" }, (s) => (s.connection === connection ? s : undefined))
    .with(P.union(undefined, { kind: "connecting" }), () => undefined)
    .exhaustive();
}

function withSession(entry: ServerEntry, key: SessionKey, session: Session): ServerEntry {
  return { ...entry, sessions: new Map(entry.sessions).set(key, session) };
}

function withoutSession(entry: ServerEntry, key: SessionKey): ServerEntry {
  return { ...entry, sessions: new Map([...entry.sessions].filter(([k]) => k !== key)) };
}

function closeLive({ abort, connection }: LiveSession): ReadonlyArray<PoolEffect> {
  return [abortEffect(abort), { type: "close", connection }];
}

function settle(
  waiters: ReadonlyArray<Waiter>,
  result: Result<McpConnection, McpPoolError>,
): PoolEffect {
  return { type: "settle", waiters, result };
}

function abortEffect(controller: AbortController): PoolEffect {
  return { type: "abort", controller };
}

function logEffect(message: string): PoolEffect {
  return { type: "log", message };
}

/** An entry with nothing open and no failures is no entry. */
function step(entry: ServerEntry, effects: ReadonlyArray<PoolEffect>): Transition {
  const blank =
    entry.sessions.size === 0 &&
    entry.ended.size === 0 &&
    entry.health.kind === "ok" &&
    entry.health.failedAttempts === 0;
  return { entry: blank ? undefined : entry, effects };
}
