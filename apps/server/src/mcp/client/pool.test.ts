import { getEventListeners } from "node:events";
import { err, ok, type Result } from "neverthrow";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { captureLogLines } from "../../test/log-lines.js";
import type { McpServer } from "../config.js";
import type { McpPoolError, McpSessionEnded } from "../errors.js";
import type { McpStore } from "../store/index.js";
import type { McpConnection } from "./client.js";
import { McpConnectionPool } from "./pool.js";
import type { SessionKey } from "./pool-state.js";
import type { Runner } from "./runner.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

// --- Fakes ---

function makeServer(id: string, name = "github"): McpServer {
  return {
    id,
    name,
    config: { transport: "stdio", command: "npx", args: [], env: {} },
    enabled: true,
    approvalStatus: "approved",
    private: false,
    trusted: true,
    lastConnectedAt: null,
    lastError: null,
    createdAt: new Date(),
  };
}

interface FakeConnection extends McpConnection {
  triggerClose(): void;
  /** `onClose` subscriptions not yet released, whether or not the connection has closed. */
  openSubscriptions(): number;
}

/** `closed` starts it closed: `onClose` then calls back at once, as the contract allows. */
function fakeConnection(opts: { closed?: boolean } = {}): FakeConnection {
  const closeListeners = new Set<() => void>();
  let closed = opts.closed ?? false;
  let subscriptions = 0;
  const fireClose = () => {
    closed = true;
    for (const cb of closeListeners) cb();
    closeListeners.clear();
  };
  return {
    callTool: vi.fn(),
    listTools: vi.fn(),
    onToolsChanged: vi.fn(() => () => {}),
    onClose(cb: () => void) {
      subscriptions++;
      let released = false;
      if (closed) cb();
      else closeListeners.add(cb);
      return () => {
        if (released) return;
        released = true;
        subscriptions--;
        closeListeners.delete(cb);
      };
    },
    async close() {
      fireClose();
    },
    triggerClose: fireClose,
    openSubscriptions: () => subscriptions,
  };
}

/** Whether `promise` has settled yet, readable synchronously. */
function settledFlag(promise: Promise<void>): { promise: Promise<void>; settled: boolean } {
  const flag = { promise, settled: false };
  void promise.finally(() => {
    flag.settled = true;
  });
  return flag;
}

/** Let every pending promise callback run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeStore(servers: McpServer[]): McpStore {
  const byId = new Map(servers.map((s) => [s.id, s]));
  return {
    getServerById: vi.fn(async (_tx: unknown, id: string) => byId.get(id)),
    recordLastConnected: vi.fn(async () => {}),
    recordLastError: vi.fn(async () => {}),
    // Other methods unused by the pool — left as undefined casts.
  } as unknown as McpStore;
}

const dummySecrets = {} as SecretsStore;

function makePool(
  runner: Runner,
  store: McpStore = makeStore([makeServer("s1")]),
  idleEvictionMs = 60_000,
  maxSessionsPerServer = 10,
): McpConnectionPool {
  return new McpConnectionPool({
    store,
    secrets: dummySecrets,
    runInTx: fakeRunInTx,
    runner,
    idleEvictionMs,
    maxSessionsPerServer,
  });
}

const CONV = "conv-1";

/** The connection one call of `key`'s was given; fails the test on an error. */
async function connected(
  pool: McpConnectionPool,
  serverId: string,
  key: SessionKey = CONV,
): Promise<McpConnection> {
  const result = await pool.withSession(serverId, key, async (connection) => ok(connection));
  if (result.isErr()) throw new Error(`expected a connection, got ${result.error.code}`);
  return result.value;
}

/** Why a call of `key`'s was given no connection; fails the test on a connection. */
async function failure(
  pool: McpConnectionPool,
  serverId: string,
  key: SessionKey = CONV,
): Promise<McpPoolError> {
  const result = await pool.withSession(serverId, key, async () => ok(undefined));
  if (result.isOk()) throw new Error("expected withSession to fail");
  return result.error;
}

/** A call of `key`'s that holds its session until `release`. */
async function holding(pool: McpConnectionPool, serverId: string, key: SessionKey) {
  const held = Promise.withResolvers<void>();
  const given = Promise.withResolvers<McpConnection>();
  const done = pool.withSession(serverId, key, (connection) => {
    given.resolve(connection);
    return held.promise.then(() => ok(undefined));
  });
  return {
    connection: await given.promise,
    release: async () => {
      held.resolve();
      await done;
    },
  };
}

function sessionKind(pool: McpConnectionPool, serverId: string, key: SessionKey = CONV) {
  return pool.__getEntryState(serverId)?.sessions.get(key)?.kind;
}

/** A runner giving every spawn a connection of its own, in order. */
function freshRunner() {
  const connections: FakeConnection[] = [];
  const spawn = vi.fn<Runner["spawn"]>(async () => {
    const connection = fakeConnection();
    vi.spyOn(connection, "close");
    connections.push(connection);
    return connection;
  });
  return { spawn, connections };
}

// --- Tests ---

afterEach(() => {
  vi.useRealTimers();
});

describe("a session the server has ended", () => {
  const ENDED: McpSessionEnded = { code: "session_ended", error: new Error("404") };

  /** A call that is answered when the test says, on each connection it is given. */
  function pendingCall(pool: McpConnectionPool, key: SessionKey = CONV) {
    const runs: Array<{
      connection: McpConnection;
      repeated: boolean;
      answer: (result: Result<string, McpSessionEnded>) => void;
      fail: (e: Error) => void;
    }> = [];
    const result = pool.withSession("s1", key, (connection, { repeated }) => {
      const { promise, resolve, reject } = Promise.withResolvers<Result<string, McpSessionEnded>>();
      runs.push({ connection, repeated, answer: resolve, fail: reject });
      return promise;
    });
    return { runs, result };
  }

  it("runs the call that found out once more, in a new session, and closes the old one", async () => {
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn });
    const call = pendingCall(pool);
    await flush();
    expectDefined(call.runs[0], "run").answer(err(ENDED));
    await flush();

    expect(call.runs.map((r) => [r.connection, r.repeated])).toEqual([
      [connections[0], false],
      [connections[1], true],
    ]);
    expect(connections[0]?.close).toHaveBeenCalledOnce();
    expect(connections[0]?.openSubscriptions()).toBe(0);
    expectDefined(call.runs[1], "run").answer(ok("done"));
    expect(await call.result).toEqual(ok("done"));
    expect(await connected(pool, "s1")).toBe(connections[1]);
    await pool.close();
  });

  it("repeats a call once only, and ends the second session too", async () => {
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn });
    const use = vi.fn(async () => err(ENDED));

    expect(await pool.withSession("s1", CONV, use)).toEqual(err(ENDED));
    expect(use).toHaveBeenCalledTimes(2);
    await flush();
    for (const connection of connections) expect(connection.close).toHaveBeenCalledOnce();
    // Neither marks the server: nothing failed to connect.
    expect(pool.__getEntryState("s1")).toBeUndefined();
    await pool.close();
  });

  it("does not repeat a call that throws", async () => {
    const { spawn } = freshRunner();
    const pool = makePool({ spawn });
    const use = vi.fn(async () => {
      throw new Error("timed out");
    });
    await expect(pool.withSession("s1", CONV, use)).rejects.toThrow("timed out");
    expect(use).toHaveBeenCalledOnce();
    expect(sessionKind(pool, "s1")).toBe("live");
    await pool.close();
  });

  it("opens one new session for calls that find out one after another", async () => {
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn });
    const [early, late, slow] = [pendingCall(pool), pendingCall(pool), pendingCall(pool)];
    await flush();

    expectDefined(early.runs[0], "run").answer(err(ENDED));
    await flush();
    expectDefined(late.runs[0], "run").answer(err(ENDED));
    await flush();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(early.runs[1]?.connection).toBe(connections[1]);
    expect(late.runs[1]?.connection).toBe(connections[1]);

    // Still open for the call that has not heard back.
    expect(connections[0]?.close).not.toHaveBeenCalled();
    expectDefined(slow.runs[0], "run").answer(ok("ran before the end"));
    expect(await slow.result).toEqual(ok("ran before the end"));
    expect(slow.runs).toHaveLength(1);
    expect(connections[0]?.close).toHaveBeenCalledOnce();
    expect(connections[1]?.close).not.toHaveBeenCalled();

    expectDefined(early.runs[1], "run").answer(ok("a"));
    expectDefined(late.runs[1], "run").answer(ok("b"));
    await Promise.all([early.result, late.result]);
    await pool.close();
  });

  it("leaves another conversation's session alone", async () => {
    const { spawn } = freshRunner();
    const pool = makePool({ spawn });
    const other = await connected(pool, "s1", "conv-2");
    await pool.withSession("s1", CONV, async () => err(ENDED));
    expect(await connected(pool, "s1", "conv-2")).toBe(other);
    await pool.close();
  });

  it("fails the call when the reconnect fails, counting it as any failed connect", async () => {
    const spawn = vi
      .fn<Runner["spawn"]>()
      .mockResolvedValueOnce(fakeConnection())
      .mockRejectedValueOnce(new Error("refused"));
    const pool = makePool({ spawn });
    const use = vi.fn(async () => err(ENDED));
    expect(await pool.withSession("s1", CONV, use)).toEqual(
      err({ code: "connect_failed", error: new Error("refused") }),
    );
    expect(use).toHaveBeenCalledOnce();
    expect(pool.__getEntryState("s1")?.health).toEqual({ kind: "ok", failedAttempts: 1 });
    await pool.close();
  });

  it("replaces the session within a cap of one", async () => {
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn }, undefined, 60_000, 1);
    const use = vi
      .fn<() => Promise<Result<string, McpSessionEnded>>>()
      .mockResolvedValueOnce(err(ENDED))
      .mockResolvedValueOnce(ok("done"));
    expect(await pool.withSession("s1", CONV, use)).toEqual(ok("done"));
    expect(connections).toHaveLength(2);
    expect(pool.__getEntryState("s1")?.sessions.size).toBe(1);
    await pool.close();
  });

  it("gives the replacement the ended session's place, not another caller", async () => {
    const { spawn } = freshRunner();
    const pool = makePool({ spawn }, undefined, 60_000, 1);
    const call = pendingCall(pool);
    await flush();
    expectDefined(call.runs[0], "run").answer(err(ENDED));
    // Another conversation asks on every microtask of the replacement.
    const others: Promise<McpPoolError>[] = [];
    for (let step = 0; step < 20; step++) {
      others.push(failure(pool, "s1", "conv-2"));
      await null;
    }
    expect(new Set((await Promise.all(others)).map((e) => e.code))).toEqual(
      new Set(["at_capacity"]),
    );
    await flush();
    expectDefined(call.runs[1], "run").answer(ok("done"));
    expect(await call.result).toEqual(ok("done"));
    await pool.close();
  });

  it.each([
    ["evict", "old"],
    ["evict", "replacement"],
    ["close", "old"],
    ["close", "replacement"],
  ] as const)(
    "%s waits for an ended session's connection to close, and for the replacement's, the %s one closing first",
    async (teardown, first) => {
      const closing = Promise.withResolvers<void>();
      const old = { ...fakeConnection(), close: vi.fn(() => closing.promise) };
      const replacement = fakeConnection();
      const closingReplacement = Promise.withResolvers<void>();
      const closeReplacement = vi
        .spyOn(replacement, "close")
        .mockReturnValue(closingReplacement.promise);
      const arriving = Promise.withResolvers<McpConnection>();
      const spawn = vi
        .fn<Runner["spawn"]>()
        .mockResolvedValueOnce(old)
        .mockReturnValueOnce(arriving.promise);
      const pool = makePool({ spawn });
      const [found, held] = [pendingCall(pool), pendingCall(pool)];
      await flush();
      expectDefined(found.runs[0], "run").answer(err(ENDED));
      await flush();
      expect(old.close).not.toHaveBeenCalled();

      const done = settledFlag(teardown === "evict" ? pool.evict("s1") : pool.close());
      expect(old.close).toHaveBeenCalledOnce();
      expect(await found.result).toEqual(
        err({ code: teardown === "evict" ? "evicted" : "pool_closed" }),
      );
      arriving.resolve(replacement);
      await flush();
      expect(closeReplacement).toHaveBeenCalledOnce();
      expect(done.settled).toBe(false);
      const [sooner, later] =
        first === "old" ? [closing, closingReplacement] : [closingReplacement, closing];
      sooner.resolve();
      await flush();
      expect(done.settled).toBe(false);
      later.resolve();
      await done.promise;

      expectDefined(held.runs[0], "run").fail(new Error("closed"));
      await expect(held.result).rejects.toThrow("closed");
      expect(old.close).toHaveBeenCalledOnce();
      await pool.close();
    },
  );
});

describe("McpConnectionPool.withSession", () => {
  it("lazy-spawns on first call, reuses on second", async () => {
    const conn = fakeConnection();
    const runner: Runner = { spawn: vi.fn(async () => conn) };
    const pool = makePool(runner);

    const a = await connected(pool, "s1");
    const b = await connected(pool, "s1");
    expect(a).toBe(b);
    expect(runner.spawn).toHaveBeenCalledTimes(1);
    await pool.close();
  });

  it("shares one connect between a conversation's concurrent first calls", async () => {
    let resolveSpawn!: (c: McpConnection) => void;
    const spawnPromise = new Promise<McpConnection>((r) => {
      resolveSpawn = r;
    });
    const conn = fakeConnection();
    const runner: Runner = { spawn: vi.fn(() => spawnPromise) };

    const pool = makePool(runner);

    const p1 = connected(pool, "s1");
    const p2 = connected(pool, "s1");
    resolveSpawn(conn);
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toBe(conn);
    expect(b).toBe(conn);
    expect(runner.spawn).toHaveBeenCalledTimes(1);
    await pool.close();
  });

  it("fails with server_not_found for an unknown id, spending no attempt on it", async () => {
    const runner: Runner = { spawn: vi.fn() };
    const store = makeStore([]);
    const pool = makePool(runner, store);
    for (let call = 0; call < 3; call++) {
      expect(await failure(pool, "missing")).toEqual({ code: "server_not_found" });
    }
    expect(runner.spawn).not.toHaveBeenCalled();
    expect(store.recordLastError).not.toHaveBeenCalled();
  });

  it("spends no attempt on a server lookup that fails", async () => {
    const runner: Runner = { spawn: vi.fn() };
    const store = makeStore([makeServer("s1")]);
    vi.mocked(store.getServerById).mockRejectedValue(new Error("db down"));
    const pool = makePool(runner, store);
    for (let call = 0; call < 3; call++) {
      expect(await failure(pool, "s1")).toEqual({
        code: "connect_failed",
        error: new Error("db down"),
      });
    }
    expect(pool.__getEntryState("s1")).toBeUndefined();
    expect(runner.spawn).not.toHaveBeenCalled();
    expect(store.recordLastError).not.toHaveBeenCalled();
  });

  it("forgets a session whose transport closes", async () => {
    const conn = fakeConnection();
    const runner: Runner = { spawn: vi.fn(async () => conn) };
    const pool = makePool(runner);

    await connected(pool, "s1");
    conn.triggerClose();
    expect(pool.__getEntryState("s1")).toBeUndefined();
    await pool.close();
  });

  it("attempts one reconnect after a transport close", async () => {
    const conn1 = fakeConnection();
    const conn2 = fakeConnection();
    const spawn = vi
      .fn<Runner["spawn"]>()
      .mockResolvedValueOnce(conn1)
      .mockResolvedValueOnce(conn2);
    const pool = makePool({ spawn });

    await connected(pool, "s1");
    conn1.triggerClose();
    const reconnect = await connected(pool, "s1");
    expect(reconnect).toBe(conn2);
    expect(spawn).toHaveBeenCalledTimes(2);
    await pool.close();
  });

  it("marks the server unhealthy after a second consecutive spawn failure", async () => {
    const conn1 = fakeConnection();
    const spawn = vi
      .fn<Runner["spawn"]>()
      .mockResolvedValueOnce(conn1)
      .mockRejectedValueOnce(new Error("boom-1"))
      .mockRejectedValueOnce(new Error("boom-2"));
    const pool = makePool({ spawn });

    await connected(pool, "s1");
    conn1.triggerClose();
    expect(await failure(pool, "s1")).toMatchObject({
      error: new Error("boom-1"),
    });
    expect(await failure(pool, "s1")).toMatchObject({
      error: new Error("boom-2"),
    });
    expect(pool.__getEntryState("s1")?.health.kind).toBe("unhealthy");
    // Subsequent calls fail fast — no further spawn attempt.
    spawn.mockClear();
    expect(await failure(pool, "s1")).toEqual({
      code: "server_unhealthy",
      lastError: "boom-2",
    });
    expect(spawn).not.toHaveBeenCalled();
    await pool.close();
  });

  it("reset() clears unhealthy state", async () => {
    const spawn = vi
      .fn<Runner["spawn"]>()
      .mockRejectedValueOnce(new Error("boom-1"))
      .mockRejectedValueOnce(new Error("boom-2"))
      .mockResolvedValueOnce(fakeConnection());
    const pool = makePool({ spawn });

    await failure(pool, "s1");
    await failure(pool, "s1");
    expect(pool.__getEntryState("s1")?.health.kind).toBe("unhealthy");
    pool.reset("s1");
    await connected(pool, "s1");
    await pool.close();
  });

  it("does not abandon a live connection when recordLastConnected fails", async () => {
    const conn = fakeConnection();
    // Store throws on the persistence call but the connection itself is healthy.
    const store = {
      getServerById: vi.fn(async () => makeServer("s1")),
      recordLastConnected: vi.fn(async () => {
        throw new Error("db down");
      }),
      recordLastError: vi.fn(async () => {}),
    } as unknown as McpStore;
    const pool = makePool({ spawn: vi.fn(async () => conn) }, store);
    const c = await connected(pool, "s1");
    expect(c).toBe(conn);
    expect(sessionKind(pool, "s1")).toBe("live");
    await pool.close();
  });

  it("reset leaves a live session open", async () => {
    const conn = fakeConnection();
    const closeSpy = vi.spyOn(conn, "close");
    const pool = makePool({ spawn: vi.fn(async () => conn) });
    await connected(pool, "s1");
    pool.reset("s1");
    // Live entry preserved; subprocess not orphaned.
    expect(sessionKind(pool, "s1")).toBe("live");
    expect(closeSpy).not.toHaveBeenCalled();
    await pool.close();
  });

  it("reset forgets an unhealthy server with nothing open", async () => {
    const spawn = vi
      .fn<Runner["spawn"]>()
      .mockRejectedValueOnce(new Error("boom-1"))
      .mockRejectedValueOnce(new Error("boom-2"));
    const pool = makePool({ spawn });
    await failure(pool, "s1");
    await failure(pool, "s1");
    expect(pool.__getEntryState("s1")?.health.kind).toBe("unhealthy");
    pool.reset("s1");
    expect(pool.__getEntryState("s1")).toBeUndefined();
    await pool.close();
  });

  it("records last_connected_at on success and last_error on failure", async () => {
    const conn = fakeConnection();
    const store = makeStore([makeServer("s1")]);
    const pool = makePool({ spawn: vi.fn(async () => conn) }, store);
    await connected(pool, "s1");
    expect(store.recordLastConnected).toHaveBeenCalledWith(
      expect.anything(),
      "s1",
      expect.any(Date),
    );
    await pool.close();

    const failingPool = makePool(
      {
        spawn: vi.fn(async () => {
          throw new Error("nope");
        }),
      },
      store,
    );
    await failure(failingPool, "s1");
    expect(store.recordLastError).toHaveBeenCalledWith(expect.anything(), "s1", "nope");
    await failingPool.close();
  });
});

describe("McpConnectionPool.evict / close", () => {
  it("evict closes a live connection and forgets the entry", async () => {
    const conn = fakeConnection();
    const closeSpy = vi.spyOn(conn, "close");
    const pool = makePool({ spawn: vi.fn(async () => conn) });
    await connected(pool, "s1");
    await pool.evict("s1");
    expect(closeSpy).toHaveBeenCalled();
    expect(pool.__getEntryState("s1")).toBeUndefined();
    await pool.close();
  });

  it("evict during a spawn fails the waiting call and closes the connection when it arrives", async () => {
    const spawned = Promise.withResolvers<McpConnection>();
    const spawn = vi.fn<Runner["spawn"]>(() => spawned.promise);
    const conn = fakeConnection();
    const closeSpy = vi.spyOn(conn, "close");
    const pool = makePool({ spawn });
    const outcome = failure(pool, "s1");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());

    const evicted = pool.evict("s1");
    spawned.resolve(conn);
    await evicted;

    expect(closeSpy).toHaveBeenCalledOnce();
    expect(pool.__getEntryState("s1")).toBeUndefined();
    expect(await outcome).toEqual({ code: "evicted" });
  });

  it("evict aborts an in-flight spawn and waits for the connection it still yields", async () => {
    const spawned = Promise.withResolvers<McpConnection>();
    const spawn = vi.fn<Runner["spawn"]>(() => spawned.promise);
    const conn = fakeConnection();
    const closeSpy = vi.spyOn(conn, "close");
    const pool = makePool({ spawn });
    const pending = failure(pool, "s1");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());

    const evicted = settledFlag(pool.evict("s1"));
    expect(await pending).toEqual({ code: "evicted" });
    await flush();
    expect(evicted.settled).toBe(false);
    expect(expectDefined(spawn.mock.calls[0], "spawn call")[3].aborted).toBe(true);

    spawned.resolve(conn);
    await evicted.promise;
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it("close waits for an in-flight connect and closes the connection it yields", async () => {
    const spawned = Promise.withResolvers<McpConnection>();
    const spawn = vi.fn<Runner["spawn"]>(() => spawned.promise);
    const conn = fakeConnection();
    const closeSpy = vi.spyOn(conn, "close");
    const pool = makePool({ spawn });
    const pending = failure(pool, "s1");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());

    const closing = settledFlag(pool.close());
    expect(await pending).toEqual({ code: "pool_closed" });
    await flush();
    expect(closing.settled).toBe(false);

    spawned.resolve(conn);
    await closing.promise;
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(pool.__getEntryState("s1")).toBeUndefined();
  });

  it("stops listening for a connection's close once it leaves the pool, even when closing it fails", async () => {
    const conn = fakeConnection();
    vi.spyOn(conn, "close").mockRejectedValue(new Error("close failed"));
    const pool = makePool({ spawn: vi.fn(async () => conn) });
    await connected(pool, "s1");
    expect(conn.openSubscriptions()).toBe(1);

    await pool.evict("s1");
    expect(conn.openSubscriptions()).toBe(0);
    await pool.close();
  });

  it("logs a failed close and a failed store write by server and error class, not by message", async () => {
    const warned = captureLogLines("warn");
    const conn = fakeConnection();
    vi.spyOn(conn, "close").mockRejectedValue(new TypeError("SENTINEL close"));
    const store = makeStore([makeServer("s1")]);
    vi.mocked(store.recordLastConnected).mockRejectedValue(new Error("SENTINEL params"));
    const pool = makePool({ spawn: vi.fn(async () => conn) }, store);

    await connected(pool, "s1");
    await pool.close();

    expect(JSON.stringify(warned())).not.toContain("SENTINEL");
    expect(warned()).toEqual([
      expect.objectContaining({
        serverId: "s1",
        err: { name: "Error", frames: expect.any(Array) },
        msg: "recordLastConnected failed",
      }),
      expect.objectContaining({
        serverId: "s1",
        err: { name: "TypeError", frames: expect.any(Array) },
        msg: "closing an MCP connection failed",
      }),
    ]);
  });

  it("evict waits for an abandoned spawn to reject", async () => {
    // As `HostRunner` does: on abort it closes what it started, and rejects once that is done.
    const exited = Promise.withResolvers<void>();
    const spawn = vi.fn<Runner["spawn"]>(
      (_server, _secrets, _runInTx, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            void exited.promise.then(() => reject(signal.reason));
          });
        }),
    );
    const pool = makePool({ spawn });
    const failed = failure(pool, "s1");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());

    const evicted = settledFlag(pool.evict("s1"));
    expect(await failed).toEqual({ code: "evicted" });
    await flush();
    expect(evicted.settled).toBe(false);

    exited.resolve();
    await evicted.promise;
  });

  it("starts no spawn for a connect evicted during its server lookup", async () => {
    const lookup = Promise.withResolvers<McpServer | undefined>();
    const store = makeStore([]);
    vi.mocked(store.getServerById).mockReturnValueOnce(lookup.promise);
    const spawn = vi.fn<Runner["spawn"]>();
    const pool = makePool({ spawn }, store);
    const failed = failure(pool, "s1");
    await vi.waitFor(() => expect(store.getServerById).toHaveBeenCalledOnce());

    const evicted = pool.evict("s1");
    expect(await failed).toEqual({ code: "evicted" });
    lookup.resolve(makeServer("s1"));
    await evicted;
    expect(spawn).not.toHaveBeenCalled();
  });

  it("fails every call after close with pool_closed", async () => {
    const pool = makePool({ spawn: vi.fn(async () => fakeConnection()) });
    await pool.close();
    expect(await failure(pool, "s1")).toEqual({ code: "pool_closed" });
  });
});

describe("McpConnectionPool transport close", () => {
  it("takes a connection that closed before the pool watched it as closed, and reconnects", async () => {
    vi.useFakeTimers();
    const dead = fakeConnection({ closed: true });
    const fresh = fakeConnection();
    const spawn = vi.fn<Runner["spawn"]>().mockResolvedValueOnce(dead).mockResolvedValueOnce(fresh);
    const pool = makePool({ spawn });

    await connected(pool, "s1");
    expect(pool.__getEntryState("s1")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(dead.openSubscriptions()).toBe(0);

    expect(await connected(pool, "s1")).toBe(fresh);
    expect(spawn).toHaveBeenCalledTimes(2);
    await pool.close();
  });

  it("releases its close subscription when the transport closes", async () => {
    const conn = fakeConnection();
    const pool = makePool({ spawn: vi.fn(async () => conn) });
    await connected(pool, "s1");
    conn.triggerClose();
    expect(conn.openSubscriptions()).toBe(0);
    await pool.close();
  });
});

describe("McpConnectionPool idle eviction", () => {
  const IDLE_MS = 1_000;

  it("closes a live connection once it has gone the idle period unused", async () => {
    vi.useFakeTimers();
    const conn = fakeConnection();
    const closeSpy = vi.spyOn(conn, "close");
    const pool = makePool({ spawn: vi.fn(async () => conn) }, undefined, IDLE_MS);
    await connected(pool, "s1");

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(sessionKind(pool, "s1")).toBe("live");
    await vi.advanceTimersByTimeAsync(1);
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(pool.__getEntryState("s1")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts the idle period from the last use", async () => {
    vi.useFakeTimers();
    const conn = fakeConnection();
    const closeSpy = vi.spyOn(conn, "close");
    const pool = makePool({ spawn: vi.fn(async () => conn) }, undefined, IDLE_MS);
    await connected(pool, "s1");
    await vi.advanceTimersByTimeAsync(600);
    await connected(pool, "s1");

    // The first timer fires 400ms after the last use and re-arms for the rest.
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(closeSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(closeSpy).toHaveBeenCalledOnce();
    expect(pool.__getEntryState("s1")).toBeUndefined();
  });

  it("disarms the idle timer when the connection leaves the pool", async () => {
    vi.useFakeTimers();
    const closing = fakeConnection();
    const dropping = fakeConnection();
    const pool = makePool(
      {
        spawn: vi
          .fn<Runner["spawn"]>()
          .mockResolvedValueOnce(closing)
          .mockResolvedValueOnce(dropping),
      },
      makeStore([makeServer("s1"), makeServer("s2")]),
      IDLE_MS,
    );
    await connected(pool, "s1");
    await connected(pool, "s2");
    expect(vi.getTimerCount()).toBe(2);

    await pool.evict("s1");
    expect(vi.getTimerCount()).toBe(1);
    dropping.triggerClose();
    expect(vi.getTimerCount()).toBe(0);
    await pool.close();
  });

  it("keeps one abort listener per timer across re-arms", async () => {
    vi.useFakeTimers();
    const pool = makePool({ spawn: vi.fn(async () => fakeConnection()) }, undefined, IDLE_MS);
    await connected(pool, "s1");
    const signal = liveSignal(pool, "s1");
    const listeners = getEventListeners(signal, "abort").length;

    // Used 1ms before each check, so each check re-arms for all but 1ms of the period.
    let untilCheck = IDLE_MS;
    for (let check = 0; check < 3; check++) {
      await vi.advanceTimersByTimeAsync(untilCheck - 1);
      await connected(pool, "s1");
      await vi.advanceTimersByTimeAsync(1);
      untilCheck = IDLE_MS - 1;
    }
    expect(sessionKind(pool, "s1")).toBe("live");
    expect(getEventListeners(signal, "abort")).toHaveLength(listeners);
    await pool.close();
  });

  it("waits out an idle period beyond the timer ceiling instead of checking at once", async () => {
    vi.useFakeTimers();
    const pool = makePool({ spawn: vi.fn(async () => fakeConnection()) }, undefined, 2 ** 31);
    const start = Date.now();
    await connected(pool, "s1");

    await vi.advanceTimersByTimeAsync(1);
    expect(sessionKind(pool, "s1")).toBe("live");
    // Node fires a longer delay after 1ms; the timer is capped at the ceiling and re-arms from there.
    vi.advanceTimersToNextTimer();
    expect(Date.now() - start).toBe(2 ** 31 - 1);
    expect(sessionKind(pool, "s1")).toBe("live");
    await pool.close();
  });
});

/** The signal the live session's watch runs under. */
function liveSignal(pool: McpConnectionPool, serverId: string): AbortSignal {
  const session = pool.__getEntryState(serverId)?.sessions.get(CONV);
  if (session?.kind !== "live") throw new Error(`expected a live session, got ${session?.kind}`);
  return session.abort.signal;
}

describe("McpConnectionPool sessions by conversation", () => {
  it("gives each conversation a session of its own, and each its own again", async () => {
    const { spawn } = freshRunner();
    const pool = makePool({ spawn });

    const a = await connected(pool, "s1", "conv-a");
    const b = await connected(pool, "s1", "conv-b");
    expect(a).not.toBe(b);
    expect(await connected(pool, "s1", "conv-a")).toBe(a);
    expect(await connected(pool, "s1", "conv-b")).toBe(b);
    expect(spawn).toHaveBeenCalledTimes(2);
    await pool.close();
  });

  it("keeps them apart when their first calls race, whichever connects first", async () => {
    const spawns = [
      Promise.withResolvers<McpConnection>(),
      Promise.withResolvers<McpConnection>(),
    ] as const;
    const spawn = vi
      .fn<Runner["spawn"]>()
      .mockReturnValueOnce(spawns[0].promise)
      .mockReturnValueOnce(spawns[1].promise);
    const pool = makePool({ spawn });
    const calls = ["conv-a", "conv-b", "conv-a", "conv-b"].map((key) => connected(pool, "s1", key));
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));

    const [first, second] = [fakeConnection(), fakeConnection()];
    spawns[1].resolve(second);
    await flush();
    spawns[0].resolve(first);

    const [a1, b1, a2, b2] = await Promise.all(calls);
    expect([a1, a2]).toEqual([first, first]);
    expect(a1).toBe(a2);
    expect(b1).toBe(second);
    expect(b2).toBe(second);
    expect(spawn).toHaveBeenCalledTimes(2);
    await pool.close();
  });

  it("closes one conversation's idle session and leaves another's live", async () => {
    vi.useFakeTimers();
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn }, undefined, 1_000);
    await connected(pool, "s1", "conv-a");
    await vi.advanceTimersByTimeAsync(600);
    const b = await connected(pool, "s1", "conv-b");

    await vi.advanceTimersByTimeAsync(400);
    expect(connections[0]?.close).toHaveBeenCalledOnce();
    expect(sessionKind(pool, "s1", "conv-a")).toBeUndefined();
    expect(connections[1]?.close).not.toHaveBeenCalled();
    expect(await connected(pool, "s1", "conv-b")).toBe(b);
    await pool.close();
  });

  it("keeps a session open while a call holds it past the idle period", async () => {
    vi.useFakeTimers();
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn }, undefined, 1_000);
    const call = await holding(pool, "s1", "conv-a");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(connections[0]?.close).not.toHaveBeenCalled();

    await call.release();
    await vi.advanceTimersByTimeAsync(999);
    expect(connections[0]?.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(connections[0]?.close).toHaveBeenCalledOnce();
  });

  it("loses only the session whose transport closed", async () => {
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn });
    const a = await connected(pool, "s1", "conv-a");
    const b = await connected(pool, "s1", "conv-b");
    connections[0]?.triggerClose();

    expect(await connected(pool, "s1", "conv-a")).not.toBe(a);
    expect(await connected(pool, "s1", "conv-b")).toBe(b);
    await pool.close();
  });

  it.each(["evict", "close"] as const)(
    "%s closes every conversation's session, live or connecting",
    async (teardown) => {
      const { spawn, connections } = freshRunner();
      const pool = makePool({ spawn });
      await connected(pool, "s1", "conv-a");
      await connected(pool, "s1", "conv-b");
      const arriving = Promise.withResolvers<McpConnection>();
      const late = fakeConnection();
      const closeLate = vi.spyOn(late, "close");
      spawn.mockReturnValueOnce(arriving.promise);
      const pending = failure(pool, "s1", "conv-c");
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));

      const ended = settledFlag(teardown === "evict" ? pool.evict("s1") : pool.close());
      expect(await pending).toEqual({ code: teardown === "evict" ? "evicted" : "pool_closed" });
      await flush();
      expect(ended.settled).toBe(false);
      arriving.resolve(late);
      await ended.promise;

      for (const connection of connections) expect(connection.close).toHaveBeenCalledOnce();
      expect(closeLate).toHaveBeenCalledOnce();
      expect(pool.__getEntryState("s1")).toBeUndefined();
    },
  );

  it("evict leaves another server's sessions open", async () => {
    const { spawn } = freshRunner();
    const pool = makePool({ spawn }, makeStore([makeServer("s1"), makeServer("s2")]));
    await connected(pool, "s1");
    const other = await connected(pool, "s2");
    await pool.evict("s1");
    expect(await connected(pool, "s2")).toBe(other);
    await pool.close();
  });

  it("counts failures across conversations, and keeps a live session of an unhealthy server", async () => {
    const { spawn } = freshRunner();
    const pool = makePool({ spawn });
    const a = await connected(pool, "s1", "conv-a");
    spawn.mockRejectedValueOnce(new Error("boom-1")).mockRejectedValueOnce(new Error("boom-2"));
    await failure(pool, "s1", "conv-b");
    await failure(pool, "s1", "conv-c");

    expect(await failure(pool, "s1", "conv-d")).toEqual({
      code: "server_unhealthy",
      lastError: "boom-2",
    });
    expect(await connected(pool, "s1", "conv-a")).toBe(a);
    pool.reset("s1");
    await connected(pool, "s1", "conv-d");
    await pool.close();
  });

  it("counts connects that fail together once, leaving the server a retry", async () => {
    const outage = Promise.withResolvers<McpConnection>();
    const spawn = vi
      .fn<Runner["spawn"]>()
      .mockReturnValueOnce(outage.promise)
      .mockReturnValueOnce(outage.promise)
      .mockResolvedValueOnce(fakeConnection());
    const pool = makePool({ spawn });
    const failures = [failure(pool, "s1", "conv-a"), failure(pool, "s1", "conv-b")];
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
    outage.reject(new Error("down"));
    await Promise.all(failures);

    await connected(pool, "s1", "conv-a");
    await pool.close();
  });

  it("closes a symbol's session when its call ends, even by throwing", async () => {
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn });
    await connected(pool, "s1", "conv-a");
    await connected(pool, "s1", Symbol("one call"));
    await expect(
      pool.withSession("s1", Symbol("one call"), async () => {
        throw new Error("call failed");
      }),
    ).rejects.toThrow("call failed");

    expect(connections.map((c) => vi.mocked(c.close).mock.calls.length)).toEqual([0, 1, 1]);
    expect([...(pool.__getEntryState("s1")?.sessions.keys() ?? [])]).toEqual(["conv-a"]);
    await pool.close();
  });

  it("releases a conversation's session when its call throws", async () => {
    vi.useFakeTimers();
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn }, undefined, 1_000);
    await expect(
      pool.withSession("s1", "conv-a", async () => {
        throw new Error("call failed");
      }),
    ).rejects.toThrow("call failed");
    expect(sessionKind(pool, "s1", "conv-a")).toBe("live");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connections[0]?.close).toHaveBeenCalledOnce();
  });

  it("makes room at the cap by closing the least recently used session no call holds", async () => {
    vi.useFakeTimers();
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn }, undefined, 60_000, 3);
    const held = await holding(pool, "s1", "conv-a");
    for (const key of ["conv-b", "conv-c", "conv-b"]) {
      await vi.advanceTimersByTimeAsync(1);
      await connected(pool, "s1", key);
    }

    await connected(pool, "s1", "conv-d");

    // conv-a is the oldest but held; conv-b was used after conv-c.
    expect(connections.map((c) => vi.mocked(c.close).mock.calls.length)).toEqual([0, 0, 1, 0]);
    await held.release();
    await pool.close();
  });

  it("opens a replacement at the cap only once the session it replaces is closed", async () => {
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn }, undefined, 60_000, 1);
    await connected(pool, "s1", "conv-a");
    const closed = Promise.withResolvers<void>();
    vi.mocked(expectDefined(connections[0], "connection").close).mockReturnValue(closed.promise);

    const replacing = connected(pool, "s1", "conv-b");
    await flush();
    expect(connections[0]?.close).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();

    closed.resolve();
    expect(await replacing).toBe(connections[1]);
    await pool.close();
  });

  it.each([
    { ended: "evict", code: "evicted", end: (pool: McpConnectionPool) => pool.evict("s1") },
    { ended: "close", code: "pool_closed", end: (pool: McpConnectionPool) => pool.close() },
  ])("$ended during a displaced session's close waits for no server lookup", async (c) => {
    const { spawn, connections } = freshRunner();
    const store = makeStore([makeServer("s1")]);
    const pool = makePool({ spawn }, store, 60_000, 1);
    await connected(pool, "s1", "conv-a");
    const closed = Promise.withResolvers<void>();
    vi.mocked(expectDefined(connections[0], "connection").close).mockReturnValue(closed.promise);
    const lookup = Promise.withResolvers<McpServer | undefined>();
    vi.mocked(store.getServerById).mockReturnValue(lookup.promise);

    const failed = failure(pool, "s1", "conv-b");
    await flush();
    const ending = settledFlag(c.end(pool));
    expect(await failed).toEqual({ code: c.code });
    await flush();
    expect(ending.settled).toBe(false);

    closed.resolve();
    await flush();
    expect(ending.settled).toBe(true);
    expect(store.getServerById).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("fails a new conversation at the cap while calls hold every session, and serves it after", async () => {
    const { spawn, connections } = freshRunner();
    const pool = makePool({ spawn }, undefined, 60_000, 1);
    const held = await holding(pool, "s1", "conv-a");

    expect(await failure(pool, "s1", "conv-b")).toEqual({ code: "at_capacity", maxSessions: 1 });
    expect(await connected(pool, "s1", "conv-a")).toBe(held.connection);
    expect(spawn).toHaveBeenCalledOnce();

    await held.release();
    await connected(pool, "s1", "conv-b");
    expect(connections[0]?.close).toHaveBeenCalledOnce();
    await pool.close();
  });
});
