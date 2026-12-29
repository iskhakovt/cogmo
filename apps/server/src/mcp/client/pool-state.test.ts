import * as R from "remeda";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { McpPoolError } from "../errors.js";
import type { McpConnection } from "./client.js";
import {
  type Health,
  type PoolEffect,
  type PoolEvent,
  type ServerEntry,
  type Session,
  type SessionKey,
  type Transition,
  transition,
  type Waiter,
} from "./pool-state.js";

/** The conversation every event in the table is about. */
const KEY = "conv-1";
const OTHER_KEY = "conv-2";
/** The session's own connect, which its live connection keeps. */
const OWN = new AbortController();
/** An abandoned connect. */
const STALE = new AbortController();
/** The controller a `get` supplies for a connect it starts. */
const FRESH = new AbortController();
/** The session's live connection. */
const LIVE = mock<McpConnection>();
/** What a connect yields. */
const ARRIVING = mock<McpConnection>();
const WAITING: Waiter = () => {};
const CALLER: Waiter = () => {};
const BOOM: McpPoolError = { code: "connect_failed", error: new Error("boom") };
const NOT_FOUND: McpPoolError = { code: "server_not_found" };
const USED_AT = 1_000;
const NOW = USED_AT + 50;

const OK: Health = { kind: "ok", failedAttempts: 0 };
const FAILED_ONCE: Health = { kind: "ok", failedAttempts: 1 };
const UNHEALTHY: Health = { kind: "unhealthy", lastError: "earlier" };

const CONNECTING: Session = {
  kind: "connecting",
  abort: OWN,
  startedUnder: OK,
  waiters: [WAITING],
};
const LIVE_SESSION: Session = {
  kind: "live",
  connection: LIVE,
  abort: OWN,
  calls: 0,
  lastUsedAt: USED_AT,
};
const IN_USE: Session = { ...LIVE_SESSION, calls: 1 };

function server(health: Health, session?: Session): ServerEntry {
  return {
    health,
    sessions: new Map(session === undefined ? [] : [[KEY, session]]),
    ended: new Map(),
  };
}

const ENDED: ServerEntry = { ...server(OK), ended: new Map([[LIVE, 1]]) };

const STATES = {
  none: undefined,
  failed_once: server(FAILED_ONCE),
  unhealthy: server(UNHEALTHY),
  connecting: server(OK, CONNECTING),
  reconnecting: server(FAILED_ONCE, { ...CONNECTING, startedUnder: FAILED_ONCE }),
  /** Another conversation's connect failed since this one started. */
  overtaken: server(FAILED_ONCE, CONNECTING),
  live: server(OK, LIVE_SESSION),
  in_use: server(OK, IN_USE),
  live_unhealthy: server(UNHEALTHY, LIVE_SESSION),
  in_use_unhealthy: server(UNHEALTHY, IN_USE),
  /** The server ended the session, which one call still holds. */
  ended: ENDED,
  /** As `ended`, with the replacement connecting. */
  ended_connecting: { ...ENDED, sessions: new Map([[KEY, CONNECTING]]) },
} satisfies Record<string, ServerEntry | undefined>;

const EVENTS = {
  get: { type: "get", key: KEY, waiter: CALLER, at: NOW, abort: FRESH, maxSessions: 10 },
  released: { type: "released", key: KEY, connection: LIVE, at: NOW },
  released_other: { type: "released", key: KEY, connection: ARRIVING, at: NOW },
  spawned_own: { type: "spawned", key: KEY, signal: OWN.signal, connection: ARRIVING, at: NOW },
  spawned_stale: { type: "spawned", key: KEY, signal: STALE.signal, connection: ARRIVING, at: NOW },
  failed_own: { type: "spawn_failed", key: KEY, signal: OWN.signal, failure: BOOM, spent: true },
  failed_own_unspent: {
    type: "spawn_failed",
    key: KEY,
    signal: OWN.signal,
    failure: NOT_FOUND,
    spent: false,
  },
  failed_stale: {
    type: "spawn_failed",
    key: KEY,
    signal: STALE.signal,
    failure: BOOM,
    spent: true,
  },
  transport_closed_own: { type: "transport_closed", key: KEY, connection: LIVE },
  transport_closed_other: { type: "transport_closed", key: KEY, connection: ARRIVING },
  session_ended_own: { type: "session_ended", key: KEY, connection: LIVE },
  session_ended_other: { type: "session_ended", key: KEY, connection: ARRIVING },
  evict: { type: "evict" },
  reset: { type: "reset" },
  idle_expired: { type: "idle", key: KEY, connection: LIVE, at: NOW, idleMs: 50 },
  idle_used: { type: "idle", key: KEY, connection: LIVE, at: NOW, idleMs: 150 },
  idle_other: { type: "idle", key: KEY, connection: ARRIVING, at: NOW, idleMs: 50 },
  pool_closed: { type: "pool_closed" },
} satisfies Record<string, PoolEvent>;

type StateName = keyof typeof STATES;
type EventName = keyof typeof EVENTS;

/** Compiles only when `T` is `never`. */
type AssertNever<T extends never> = T;
/** Typecheck fails when an event type has no fixture. */
type _EveryEventCovered = AssertNever<
  Exclude<PoolEvent["type"], (typeof EVENTS)[EventName]["type"]>
>;

type EffectType = PoolEffect["type"];
type HealthName = "ok" | "failed_once" | "unhealthy";
type SessionName = "none" | "connecting" | "live" | "in_use";
/** The server's next health, the session's next state, and the effects, in order. */
type Row = readonly [HealthName, SessionName, ReadonlyArray<EffectType>];

const ABANDONED: ReadonlyArray<EffectType> = ["close", "log"];
const GOES_LIVE: Row = ["ok", "in_use", ["settle", "watch", "record_connected"]];

/** What a state does with the events that concern another connect or connection, or nothing it has. */
function ignores(health: HealthName, session: SessionName) {
  const stay: Row = [health, session, []];
  return {
    released: stay,
    released_other: stay,
    spawned_own: [health, session, ABANDONED],
    spawned_stale: [health, session, ABANDONED],
    failed_own: stay,
    failed_own_unspent: stay,
    failed_stale: stay,
    transport_closed_own: stay,
    transport_closed_other: stay,
    session_ended_own: stay,
    session_ended_other: stay,
    evict: ["ok", "none", []],
    reset: stay,
    idle_expired: stay,
    idle_used: stay,
    idle_other: stay,
    pool_closed: ["ok", "none", []],
  } satisfies Partial<Record<EventName, Row>>;
}

const ENDS_CONNECT: Row = ["ok", "none", ["abort", "settle"]];
const ENDS_LIVE: Row = ["ok", "none", ["abort", "close"]];

/** Every (state, event) pair. */
const TABLE: Record<StateName, Record<EventName, Row>> = {
  none: { ...ignores("ok", "none"), get: ["ok", "connecting", ["connect"]] },
  failed_once: {
    ...ignores("failed_once", "none"),
    get: ["failed_once", "connecting", ["connect"]],
  },
  unhealthy: {
    ...ignores("unhealthy", "none"),
    get: ["unhealthy", "none", ["settle"]],
    reset: ["ok", "none", []],
  },
  connecting: {
    ...ignores("ok", "connecting"),
    get: ["ok", "connecting", []],
    spawned_own: GOES_LIVE,
    failed_own: ["failed_once", "none", ["settle", "record_error"]],
    failed_own_unspent: ["ok", "none", ["settle"]],
    evict: ENDS_CONNECT,
    pool_closed: ENDS_CONNECT,
  },
  reconnecting: {
    ...ignores("failed_once", "connecting"),
    get: ["failed_once", "connecting", []],
    spawned_own: GOES_LIVE,
    failed_own: ["unhealthy", "none", ["settle", "record_error"]],
    failed_own_unspent: ["failed_once", "none", ["settle"]],
    evict: ENDS_CONNECT,
    pool_closed: ENDS_CONNECT,
  },
  overtaken: {
    ...ignores("failed_once", "connecting"),
    get: ["failed_once", "connecting", []],
    spawned_own: GOES_LIVE,
    failed_own: ["failed_once", "none", ["settle", "record_error"]],
    failed_own_unspent: ["failed_once", "none", ["settle"]],
    evict: ENDS_CONNECT,
    pool_closed: ENDS_CONNECT,
  },
  live: {
    ...ignores("ok", "live"),
    get: ["ok", "in_use", ["settle"]],
    transport_closed_own: ["ok", "none", ["abort"]],
    session_ended_own: ["ok", "none", ["abort", "log"]],
    evict: ENDS_LIVE,
    idle_expired: ["ok", "none", ["abort", "close", "log"]],
    idle_used: ["ok", "live", ["arm_idle"]],
    pool_closed: ENDS_LIVE,
  },
  in_use: {
    ...ignores("ok", "in_use"),
    get: ["ok", "in_use", ["settle"]],
    released: ["ok", "live", []],
    transport_closed_own: ["ok", "none", ["abort"]],
    session_ended_own: ["ok", "none", ["abort", "log"]],
    evict: ENDS_LIVE,
    idle_expired: ["ok", "in_use", ["arm_idle"]],
    idle_used: ["ok", "in_use", ["arm_idle"]],
    pool_closed: ENDS_LIVE,
  },
  live_unhealthy: {
    ...ignores("unhealthy", "live"),
    get: ["unhealthy", "in_use", ["settle"]],
    transport_closed_own: ["unhealthy", "none", ["abort"]],
    session_ended_own: ["unhealthy", "none", ["abort", "log"]],
    evict: ENDS_LIVE,
    reset: ["ok", "live", []],
    idle_expired: ["unhealthy", "none", ["abort", "close", "log"]],
    idle_used: ["unhealthy", "live", ["arm_idle"]],
    pool_closed: ENDS_LIVE,
  },
  in_use_unhealthy: {
    ...ignores("unhealthy", "in_use"),
    get: ["unhealthy", "in_use", ["settle"]],
    released: ["unhealthy", "live", []],
    transport_closed_own: ["unhealthy", "none", ["abort"]],
    session_ended_own: ["unhealthy", "none", ["abort", "log"]],
    evict: ENDS_LIVE,
    reset: ["ok", "in_use", []],
    idle_expired: ["unhealthy", "in_use", ["arm_idle"]],
    idle_used: ["unhealthy", "in_use", ["arm_idle"]],
    pool_closed: ENDS_LIVE,
  },
  ended: {
    ...ignores("ok", "none"),
    get: ["ok", "connecting", ["connect"]],
    released: ["ok", "none", ["close"]],
    evict: ["ok", "none", ["close"]],
    pool_closed: ["ok", "none", ["close"]],
  },
  ended_connecting: {
    ...ignores("ok", "connecting"),
    get: ["ok", "connecting", []],
    released: ["ok", "connecting", ["close"]],
    spawned_own: GOES_LIVE,
    failed_own: ["failed_once", "none", ["settle", "record_error"]],
    failed_own_unspent: ["ok", "none", ["settle"]],
    evict: ["ok", "none", ["abort", "settle", "close"]],
    pool_closed: ["ok", "none", ["abort", "settle", "close"]],
  },
};

interface Pair {
  stateName: StateName;
  eventName: EventName;
  before: ServerEntry | undefined;
  after: Transition;
}

const PAIRS: Pair[] = R.keys(STATES).flatMap((stateName) =>
  R.keys(EVENTS)
    // A call holds the session it releases or finds ended, so one no call holds sees neither.
    .filter(
      (eventName) =>
        !(
          (eventName === "released" || eventName === "session_ended_own") &&
          stateName.startsWith("live")
        ),
    )
    .map((eventName) => ({
      stateName,
      eventName,
      before: STATES[stateName],
      after: transition(STATES[stateName], EVENTS[eventName]),
    })),
);

function effectsOf<T extends EffectType>(
  after: Transition,
  type: T,
): Array<Extract<PoolEffect, { type: T }>> {
  return after.effects.filter((e): e is Extract<PoolEffect, { type: T }> => e.type === type);
}

function healthName(entry: ServerEntry | undefined): HealthName {
  if (entry === undefined) return "ok";
  if (entry.health.kind === "unhealthy") return "unhealthy";
  return entry.health.failedAttempts === 0 ? "ok" : "failed_once";
}

function sessionName(entry: ServerEntry | undefined): SessionName {
  const session = entry?.sessions.get(KEY);
  if (session === undefined) return "none";
  if (session.kind === "connecting") return "connecting";
  return session.calls > 0 ? "in_use" : "live";
}

function live(lastUsedAt: number, calls: number): Extract<Session, { kind: "live" }> {
  return {
    kind: "live",
    connection: mock<McpConnection>(),
    abort: new AbortController(),
    calls,
    lastUsedAt,
  };
}

describe("the pool's server machine", () => {
  it.each(PAIRS)("$stateName × $eventName", ({ stateName, eventName, after }) => {
    const [health, session, effects] = TABLE[stateName][eventName];
    expect(healthName(after.entry)).toBe(health);
    expect(sessionName(after.entry)).toBe(session);
    expect(after.effects.map((e) => e.type)).toEqual(effects);
  });

  describe("invariants over every pair", () => {
    it("keeps no entry for a healthy server with nothing open", () => {
      for (const { stateName, eventName, after } of PAIRS) {
        const blank =
          healthName(after.entry) === "ok" &&
          sessionName(after.entry) === "none" &&
          (after.entry?.ended.size ?? 0) === 0;
        expect(after.entry === undefined, `${stateName} × ${eventName}`).toBe(blank);
      }
    });

    it("neither touches another conversation's session nor hands it out, save to end it with the server", () => {
      const other = live(0, 0);
      for (const { stateName, eventName, before } of PAIRS) {
        const after = transition(
          {
            health: before?.health ?? OK,
            ended: before?.ended ?? new Map(),
            sessions: new Map<SessionKey, Session>([
              [OTHER_KEY, other],
              ...(before?.sessions ?? []),
            ]),
          },
          EVENTS[eventName],
        );
        const label = `${stateName} × ${eventName}`;
        const ends = eventName === "evict" || eventName === "pool_closed";
        expect(after.entry?.sessions.get(OTHER_KEY), label).toBe(ends ? undefined : other);
        expect(
          effectsOf(after, "close").some((e) => e.connection === other.connection),
          label,
        ).toBe(ends);
        const handedOut = effectsOf(after, "settle").some(
          (e) => e.result.isOk() && e.result.value === other.connection,
        );
        expect(handedOut, label).toBe(false);
      }
    });

    it("makes an arriving connection the live one, or closes it", () => {
      for (const { stateName, eventName, after } of PAIRS.filter((p) =>
        p.eventName.startsWith("spawned"),
      )) {
        const session = after.entry?.sessions.get(KEY);
        const kept = session?.kind === "live" && session.connection === ARRIVING;
        const closed = effectsOf(after, "close").some((e) => e.connection === ARRIVING);
        expect(kept !== closed, `${stateName} × ${eventName}`).toBe(true);
      }
    });

    it("keeps an ended session's connection through every event but its release and the server's end", () => {
      const ends: EventName[] = ["released", "evict", "pool_closed"];
      for (const { stateName, eventName, before, after } of PAIRS) {
        if (before?.ended.size !== 1 || ends.includes(eventName)) continue;
        expect(after.entry?.ended, `${stateName} × ${eventName}`).toEqual(before.ended);
      }
    });

    it("settles every waiter exactly once", () => {
      for (const { stateName, eventName, before, after } of PAIRS) {
        const was = before?.sessions.get(KEY);
        const is = after.entry?.sessions.get(KEY);
        const waiting = was?.kind === "connecting" ? was.waiters : [];
        const stillWaiting = is?.kind === "connecting" ? is.waiters : [];
        const settled = effectsOf(after, "settle").flatMap((e) => e.waiters);
        const joined = eventName === "get" ? [CALLER] : [];
        expect(
          R.sortBy([...stillWaiting, ...settled], (w) => (w === WAITING ? 0 : 1)),
          `${stateName} × ${eventName}`,
        ).toEqual([...waiting, ...joined]);
      }
    });

    it("aborts the session's own controller, and only as the session leaves", () => {
      for (const { stateName, eventName, after } of PAIRS) {
        const aborted = effectsOf(after, "abort");
        if (aborted.length === 0) continue;
        expect(aborted, `${stateName} × ${eventName}`).toEqual([
          { type: "abort", controller: OWN },
        ]);
        expect(sessionName(after.entry), `${stateName} × ${eventName}`).toBe("none");
      }
    });
  });

  describe("single transitions", () => {
    it("fails an ended connect's waiters with the reason it ended", () => {
      for (const [eventName, code] of [
        ["evict", "evicted"],
        ["pool_closed", "pool_closed"],
      ] as const) {
        const [settled] = effectsOf(transition(STATES.connecting, EVENTS[eventName]), "settle");
        expect(settled?.result._unsafeUnwrapErr()).toEqual({ code });
      }
    });

    it("fails the waiters with the error their connect failed with", () => {
      for (const eventName of ["failed_own", "failed_own_unspent"] as const) {
        const [settled] = effectsOf(transition(STATES.connecting, EVENTS[eventName]), "settle");
        expect(settled?.waiters).toEqual([WAITING]);
        expect(settled?.result._unsafeUnwrapErr()).toBe(EVENTS[eventName].failure);
      }
    });

    it("fails a caller fast on an unhealthy server, with the last connect's error", () => {
      const { entry } = transition(STATES.reconnecting, EVENTS.failed_own);
      const [settled] = effectsOf(transition(entry, EVENTS.get), "settle");
      expect(settled?.result._unsafeUnwrapErr()).toEqual({
        code: "server_unhealthy",
        lastError: "boom",
      });
    });

    it("ignores a failure of a connect from before a reset or another's success", () => {
      const get = (key: SessionKey, abort: AbortController): PoolEvent => ({
        ...EVENTS.get,
        key,
        abort,
      });
      const fail = (key: SessionKey, abort: AbortController): PoolEvent => ({
        ...EVENTS.failed_own,
        key,
        signal: abort.signal,
      });
      const [slow, a, b, c] = R.times(4, () => new AbortController());
      if (!slow || !a || !b || !c) throw new Error("four controllers");
      const spawned: PoolEvent = { ...EVENTS.spawned_own, key: "c", signal: c.signal };
      const run = (events: ReadonlyArray<PoolEvent>) =>
        events.reduce<ServerEntry | undefined>((e, event) => transition(e, event).entry, undefined);

      const failedTwice = [get("slow", slow), get("a", a), fail("a", a), get("b", b), fail("b", b)];
      expect(run(failedTwice)?.health.kind).toBe("unhealthy");
      expect(run([...failedTwice, EVENTS.reset, fail("slow", slow)])).toBeUndefined();
      const succeeded = run([get("slow", slow), get("c", c), spawned, fail("slow", slow)]);
      expect(succeeded?.health).toEqual(OK);
    });

    it("goes live held by every waiter, watched under the connect's controller", () => {
      const joined = transition(STATES.connecting, EVENTS.get).entry;
      const { entry, effects } = transition(joined, EVENTS.spawned_own);
      expect(entry?.sessions.get(KEY)).toEqual({
        kind: "live",
        connection: ARRIVING,
        abort: OWN,
        calls: 2,
        lastUsedAt: NOW,
      });
      expect(effects).toContainEqual({
        type: "watch",
        key: KEY,
        connection: ARRIVING,
        signal: OWN.signal,
      });
    });

    it("re-arms the idle timer for the rest of the period, in full while a call holds the session", () => {
      const delay = (state: StateName, event: EventName) =>
        effectsOf(transition(STATES[state], EVENTS[event]), "arm_idle").map((e) => e.delayMs);
      expect(delay("live", "idle_used")).toEqual([100]);
      expect(delay("in_use", "idle_expired")).toEqual([50]);
      expect(delay("in_use", "idle_used")).toEqual([150]);
    });

    it("counts a released session's idle period from the release", () => {
      const { entry } = transition(STATES.in_use, EVENTS.released);
      expect(entry?.sessions.get(KEY)).toEqual({ ...LIVE_SESSION, lastUsedAt: NOW });
    });

    it("keeps an ended session's connection until its last call lets go, handing it to none", () => {
      const held = server(OK, { ...LIVE_SESSION, calls: 2 });
      const ended = transition(held, EVENTS.session_ended_own);
      expect(ended.entry).toEqual({ ...server(OK), ended: new Map([[LIVE, 2]]) });
      const one = transition(ended.entry, EVENTS.released);
      expect(one.effects).toEqual([]);
      expect(effectsOf(transition(one.entry, EVENTS.get), "connect")).toHaveLength(1);
      const none = transition(one.entry, EVENTS.released);
      expect(none).toEqual({ entry: undefined, effects: [{ type: "close", connection: LIVE }] });
    });

    it("closes a symbol's session on release", () => {
      const key = Symbol("one caller");
      const session = live(USED_AT, 1);
      const { entry, effects } = transition(
        { health: OK, sessions: new Map([[key, session]]), ended: new Map() },
        { type: "released", key, connection: session.connection, at: NOW },
      );
      expect(entry).toBeUndefined();
      expect(effects).toEqual([
        { type: "abort", controller: session.abort },
        { type: "close", connection: session.connection },
      ]);
    });
  });

  describe("at the cap", () => {
    const get: PoolEvent = { ...EVENTS.get, maxSessions: 3 };

    it("doesn't count an ended session a call still holds", () => {
      const after = transition(STATES.ended, { ...EVENTS.get, maxSessions: 1 });
      expect(after.effects.map((e) => e.type)).toEqual(["connect"]);
    });

    it("replaces the least recently used session no call holds", () => {
      const [held, newer, older] = [live(1, 1), live(30, 0), live(20, 0)];
      const { entry, effects } = transition(
        {
          health: OK,
          ended: new Map(),
          sessions: new Map([
            ["held", held],
            ["newer", newer],
            ["older", older],
          ]),
        },
        get,
      );
      expect([...(entry?.sessions.keys() ?? [])]).toEqual(["held", "newer", KEY]);
      expect(effects).toEqual([
        { type: "abort", controller: older.abort },
        { type: "log", message: expect.any(String) },
        { type: "connect", key: KEY, signal: FRESH.signal, replaces: older.connection },
      ]);
    });

    it("fails the caller when every session is held or connecting", () => {
      const full: ServerEntry = {
        health: OK,
        ended: new Map(),
        sessions: new Map<SessionKey, Session>([
          ["a", live(1, 1)],
          ["b", live(2, 1)],
          ["c", CONNECTING],
        ]),
      };
      const after = transition(full, get);
      expect(after.entry).toBe(full);
      const [settled] = effectsOf(after, "settle");
      expect(settled?.waiters).toEqual([CALLER]);
      expect(settled?.result._unsafeUnwrapErr()).toEqual({ code: "at_capacity", maxSessions: 3 });
    });

    it("closes nothing for a caller an unhealthy server fails", () => {
      const full: ServerEntry = {
        health: UNHEALTHY,
        ended: new Map(),
        sessions: new Map([
          ["a", live(1, 0)],
          ["b", live(2, 0)],
          ["c", live(3, 0)],
        ]),
      };
      const after = transition(full, get);
      expect(after.entry).toBe(full);
      expect(after.effects.map((e) => e.type)).toEqual(["settle"]);
    });
  });
});
