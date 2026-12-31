import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { describeError } from "../../util/describe-error.js";
import { loggableError } from "../../util/loggable-error.js";
import { isUntrustedStdio, type McpServer } from "../config.js";
import type { McpPoolError, McpSessionEnded } from "../errors.js";
import type { McpStore } from "../store/index.js";
import type { McpConnection } from "./client.js";
import {
  type PoolEffect,
  type PoolEvent,
  type ServerEntry,
  type SessionKey,
  transition,
} from "./pool-state.js";
import type { Runner } from "./runner.js";

const log = logger.child({ component: "mcp.pool" });

/** Node's timer ceiling; a longer delay would fire at once. An idle timer re-arms past it. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export interface McpConnectionPoolOptions {
  store: McpStore;
  secrets: SecretsStore;
  runInTx: Transactor;
  runner: Runner;
  /** ms; a live connection unused this long is closed. */
  idleEvictionMs: number;
  /**
   * The most sessions one server may have open. A new one past it closes the
   * least recently used that no call holds, or fails when each is held
   * by a call or still connecting.
   */
  maxSessionsPerServer: number;
}

/** Why a connect produced no connection, and whether it spent an attempt. */
interface ConnectFailure {
  failure: McpPoolError;
  spent: boolean;
}

/**
 * Process-singleton connection pool for MCP servers. A connection is one MCP
 * session, and each conversation has its own with each server, since a server
 * may keep state by session. Each server's entry is the machine in
 * `pool-state.ts`; the pool feeds it events and carries out the effects it
 * returns.
 *
 * - **Lazy connect.** A conversation's session opens on its first
 *   `withSession`, and its concurrent calls share the one connect.
 * - **Reconnect once.** After the transport closes, the conversation's next
 *   call reconnects; a second failed connect in a row, whoever's, leaves the
 *   server unhealthy, opening no session until `reset`.
 * - **Ended session.** A call the server answered with `session_ended` runs
 *   once more in a new session, shared with the conversation's other calls answered so.
 * - **Idle eviction.** Each live connection has a timer, closing it once it
 *   has gone `idleEvictionMs` unused.
 * - **Trust.** A stdio server the owner hasn't trusted is never started.
 * - **Cap.** A server has at most `maxSessionsPerServer` sessions.
 * - **Teardown.** `evict` and `close` abort in-flight connects, close what
 *   they still yield, and resolve once the connections are closed.
 */
export class McpConnectionPool {
  #store: McpStore;
  #secrets: SecretsStore;
  #runInTx: Transactor;
  #runner: Runner;
  #idleEvictionMs: number;
  #maxSessionsPerServer: number;
  #entries = new Map<string, ServerEntry>();
  /** Effects still running per server: connects, closes and store writes. */
  #work = new Map<string, Set<Promise<void>>>();
  #closed = false;

  constructor(opts: McpConnectionPoolOptions) {
    this.#store = opts.store;
    this.#secrets = opts.secrets;
    this.#runInTx = opts.runInTx;
    this.#runner = opts.runner;
    this.#idleEvictionMs = opts.idleEvictionMs;
    this.#maxSessionsPerServer = opts.maxSessionsPerServer;
  }

  /**
   * Run `use` on `key`'s own session with the server, opening it if there is
   * none. Idling and the cap leave it open until `use` settles; a symbol's
   * session closes then. When `use` finds that the server has ended the
   * session, it runs once more, `repeated`, on a new one. What it throws
   * passes through.
   */
  async withSession<T>(
    serverId: string,
    key: SessionKey,
    use: (
      connection: McpConnection,
      run: { repeated: boolean },
    ) => Promise<Result<T, McpSessionEnded>>,
  ): Promise<Result<T, McpPoolError>> {
    return this.#run(serverId, key, use, { repeated: false });
  }

  async #run<T>(
    serverId: string,
    key: SessionKey,
    use: (
      connection: McpConnection,
      run: { repeated: boolean },
    ) => Promise<Result<T, McpSessionEnded>>,
    run: { repeated: boolean },
  ): Promise<Result<T, McpPoolError>> {
    const session = await this.#getConnection(serverId, key);
    if (session.isErr()) return err(session.error);
    const connection = session.value;
    try {
      const used = await use(connection, run);
      if (used.isOk()) return used;
      this.#feed(serverId, { type: "session_ended", key, connection });
      if (run.repeated) return used;
    } finally {
      this.#feed(serverId, { type: "released", key, connection, at: Date.now() });
    }
    // Nothing is awaited between the old session leaving and this asking for
    // the new one, so no other caller takes its place at the cap.
    return this.#run(serverId, key, use, { repeated: true });
  }

  /**
   * Forget a removed server: close every live connection to it, and abort every
   * connect, whose waiters fail with `evicted` and whose connection is closed
   * if it still arrives. Resolves once they are closed.
   */
  async evict(serverId: string): Promise<void> {
    const running = [...(this.#work.get(serverId) ?? [])];
    await Promise.all([...this.#feed(serverId, { type: "evict" }), ...running]);
  }

  /** Let an unhealthy server open sessions again. Its live sessions, and any other server, are untouched. */
  reset(serverId: string): void {
    this.#feed(serverId, { type: "reset" });
  }

  /** Close every connection, including those in-flight connects still yield, and wait for it. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const serverId of [...this.#entries.keys()]) {
      this.#feed(serverId, { type: "pool_closed" });
    }
    while (this.#work.size > 0) {
      await Promise.all([...this.#work.values()].flatMap((running) => [...running]));
    }
  }

  /** Test seam — inspect entry state without exposing it as part of the public API. */
  __getEntryState(serverId: string): ServerEntry | undefined {
    return this.#entries.get(serverId);
  }

  async #getConnection(
    serverId: string,
    key: SessionKey,
  ): Promise<Result<McpConnection, McpPoolError>> {
    if (this.#closed) return err({ code: "pool_closed" });
    const outcome = Promise.withResolvers<Result<McpConnection, McpPoolError>>();
    this.#feed(serverId, {
      type: "get",
      key,
      waiter: outcome.resolve,
      at: Date.now(),
      abort: new AbortController(),
      maxSessions: this.#maxSessionsPerServer,
    });
    return outcome.promise;
  }

  /** Move the server's entry on `event` and carry out the effects; resolves with the ones still running. */
  #feed(serverId: string, event: PoolEvent): ReadonlyArray<Promise<void>> {
    const next = transition(this.#entries.get(serverId), event);
    if (next.entry === undefined) this.#entries.delete(serverId);
    else this.#entries.set(serverId, next.entry);
    return next.effects.flatMap((effect) => this.#execute(serverId, effect));
  }

  #execute(serverId: string, effect: PoolEffect): ReadonlyArray<Promise<void>> {
    return match(effect)
      .returnType<ReadonlyArray<Promise<void>>>()
      .with({ type: "connect" }, ({ key, signal, replaces }) => [
        this.#track(serverId, this.#connect(serverId, key, signal, replaces)),
      ])
      .with({ type: "abort" }, ({ controller }) => {
        controller.abort();
        return [];
      })
      .with({ type: "settle" }, ({ waiters, result }) => {
        for (const waiter of waiters) waiter(result);
        return [];
      })
      .with({ type: "close" }, ({ connection }) => [
        this.#track(serverId, this.#closeConnection(serverId, connection)),
      ])
      .with({ type: "watch" }, ({ key, connection, signal }) => {
        this.#watch(serverId, key, connection, signal);
        return [];
      })
      .with({ type: "arm_idle" }, ({ key, connection, signal, delayMs }) => {
        this.#armIdle(serverId, key, connection, signal, delayMs);
        return [];
      })
      .with({ type: "record_connected" }, () => [
        this.#track(
          serverId,
          this.#record(serverId, "recordLastConnected", (tx) =>
            this.#store.recordLastConnected(tx, serverId, new Date()),
          ),
        ),
      ])
      .with({ type: "record_error" }, ({ message }) => [
        this.#track(
          serverId,
          this.#record(serverId, "recordLastError", (tx) =>
            this.#store.recordLastError(tx, serverId, message),
          ),
        ),
      ])
      .with({ type: "log" }, ({ message }) => {
        log.debug({ serverId }, message);
        return [];
      })
      .exhaustive();
  }

  /**
   * Resolves once its outcome is fed and the effects that set off are done, or
   * once `replaces` is closed if `signal` aborted by then: the session has left
   * the entry with its waiters settled, so there is no outcome to feed.
   */
  async #connect(
    serverId: string,
    key: SessionKey,
    signal: AbortSignal,
    replaces: McpConnection | undefined,
  ): Promise<void> {
    if (replaces !== undefined) {
      await this.#closeConnection(serverId, replaces);
      if (signal.aborted) return;
    }
    const spawned = await this.#spawn(serverId, signal);
    const event = spawned.match<PoolEvent>(
      (connection) => ({ type: "spawned", key, signal, connection, at: Date.now() }),
      ({ failure, spent }) => ({ type: "spawn_failed", key, signal, failure, spent }),
    );
    await Promise.all(this.#feed(serverId, event));
  }

  async #spawn(
    serverId: string,
    signal: AbortSignal,
  ): Promise<Result<McpConnection, ConnectFailure>> {
    const found: Result<McpServer, McpPoolError> = await this.#runInTx((tx) =>
      this.#store.getServerById(tx, serverId),
    ).then(
      (server) => (server ? ok(server) : err({ code: "server_not_found" })),
      (e: unknown) => err({ code: "connect_failed", error: asError(e) }),
    );
    if (found.isErr()) return err({ failure: found.error, spent: false });
    if (isUntrustedStdio(found.value)) {
      return err({ failure: { code: "untrusted_stdio", name: found.value.name }, spent: false });
    }
    try {
      signal.throwIfAborted();
      return ok(await this.#runner.spawn(found.value, this.#secrets, this.#runInTx, signal));
    } catch (e) {
      return err({ failure: { code: "connect_failed", error: asError(e) }, spent: true });
    }
  }

  /** Until `signal` aborts: feed the transport closing, and arm the idle timer. */
  #watch(serverId: string, key: SessionKey, connection: McpConnection, signal: AbortSignal): void {
    const unsubscribe = connection.onClose(() => {
      this.#feed(serverId, { type: "transport_closed", key, connection });
    });
    if (signal.aborted) unsubscribe();
    else signal.addEventListener("abort", unsubscribe, { once: true });
    this.#armIdle(serverId, key, connection, signal, this.#idleEvictionMs);
  }

  #armIdle(
    serverId: string,
    key: SessionKey,
    connection: McpConnection,
    signal: AbortSignal,
    delayMs: number,
  ): void {
    if (signal.aborted) return;
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", disarm);
        this.#feed(serverId, {
          type: "idle",
          key,
          connection,
          at: Date.now(),
          idleMs: this.#idleEvictionMs,
        });
      },
      Math.min(delayMs, MAX_TIMER_DELAY_MS),
    );
    timer.unref();
    const disarm = () => clearTimeout(timer);
    signal.addEventListener("abort", disarm, { once: true });
  }

  async #closeConnection(serverId: string, connection: McpConnection): Promise<void> {
    try {
      await connection.close();
    } catch (e) {
      log.warn({ err: loggableError(e), serverId }, "closing an MCP connection failed");
    }
  }

  /** Best-effort bookkeeping: a failed write is logged and changes nothing. */
  async #record(
    serverId: string,
    what: string,
    write: (tx: Transaction) => Promise<unknown>,
  ): Promise<void> {
    try {
      await this.#runInTx(write);
    } catch (e) {
      log.warn({ err: loggableError(e), serverId }, `${what} failed`);
    }
  }

  /** Effects catch their own failures, so a tracked one never rejects. */
  #track(serverId: string, work: Promise<void>): Promise<void> {
    const running = this.#work.get(serverId) ?? new Set();
    this.#work.set(serverId, running);
    running.add(work);
    void work.finally(() => {
      running.delete(work);
      if (running.size === 0) this.#work.delete(serverId);
    });
    return work;
  }
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(describeError(e));
}
