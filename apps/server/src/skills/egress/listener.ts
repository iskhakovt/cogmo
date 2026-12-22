import { setTimeout as sleep } from "node:timers/promises";
import { err, type Result, ResultAsync } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { EgressListenerFailure, ServeStore } from "../../serve/store/index.js";
import { abortable } from "../../util/abortable.js";
import { loggableError } from "../../util/loggable-error.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { EgressCa, EgressProxy, EgressProxyEnd } from "./proxy.js";
import type { EgressProxyLock, HeldProxyLock } from "./proxy-lock.js";

/**
 * The listener's life in `cogmo serve` (design/skills.md → Egress proxy → One
 * path → Listener state): one proxy per database, run by whoever holds the
 * proxy lock, its state published for other processes.
 */

const log = logger.child({ component: "skills.egress" });

export interface EgressListenerTiming {
  /** Between tries for the proxy lock. */
  lockPollMs: number;
  heartbeatMs: number;
  /** Before the first retry of a failed listener; each doubles it until one answers a heartbeat. */
  minBackoffMs: number;
  maxBackoffMs: number;
}

export interface EgressListenerDeps {
  lock: EgressProxyLock;
  /** For the one write a process makes of its own row once it gave the lock up. */
  runInTx: Transactor;
  serve: ServeStore;
  egress: Pick<SkillEgressStore, "failLostEgress">;
  /** The CA to sign with, read once each time the lock is taken, in the holder's transactions. */
  takeUpCa(runInTx: Transactor): Promise<EgressCa>;
  /** Gives up once `signal` aborts. Whatever it started is gone when it rejects. */
  start(ca: EgressCa, signal: AbortSignal): Promise<EgressProxy>;
  probe(socketPath: string): Promise<boolean>;
  timing: EgressListenerTiming;
}

/** Where this process's listener stands. */
export type EgressListenerState =
  /** Another process holds the proxy, or the database is out of reach. */
  | { kind: "waiting" }
  | { kind: "starting" }
  | { kind: "listening" }
  | { kind: "failed"; failure: EgressListenerFailure }
  | { kind: "stopped" };

export interface EgressListener {
  state(): EgressListenerState;
  /**
   * Closes the proxy, gives the lock up, then says so. The last waits for the
   * database, so the caller bounds it.
   */
  stop(): Promise<void>;
}

/** Why a listener that was up comes down. */
type ListenerEnd =
  | { kind: "stopping" }
  /** The lock is another's to take, or another holder has marked this row `stopped`. */
  | { kind: "displaced" }
  | { kind: "dead" }
  /** The proxy ended, and nobody here asked it to. */
  | { kind: "ended"; why: EgressProxyEnd };

/** Probes in a row a listener may miss: one can be lost to a full gate. */
const PROBE_MISSES = 2;

export function runEgressListener(deps: EgressListenerDeps): EgressListener {
  const { serve, timing } = deps;
  const stopping = new AbortController();
  const { signal } = stopping;
  let state: EgressListenerState = { kind: "waiting" };
  let instance: string | null = null;

  /** Resolves early once `until` aborts. */
  const pause = (ms: number, until: AbortSignal) =>
    sleep(ms, undefined, { signal: until }).catch(() => undefined);

  /** `failure`, once what caused it is in the log. */
  const because = (e: unknown, failure: EgressListenerFailure): EgressListenerFailure => {
    if (!signal.aborted) {
      log.error({ err: loggableError(e), failure }, "skills egress listener failed; retrying");
    }
    return failure;
  };

  /** Until the listener has to come down, and why. `answered` is told of each heartbeat it answers. */
  const watch = async (
    held: HeldProxyLock,
    proxy: EgressProxy,
    id: string,
    answered: () => void,
  ): Promise<ListenerEnd> => {
    let misses = 0;
    let why: EgressProxyEnd | null = null;
    const gone = new AbortController();
    void proxy.ended.then((end) => {
      why = end;
      gone.abort();
    });
    const down = AbortSignal.any([signal, gone.signal]);
    const isDown = (): ListenerEnd | null => {
      if (signal.aborted) return { kind: "stopping" };
      return why === null ? null : { kind: "ended", why };
    };
    const beat = async (): Promise<ListenerEnd | null> => {
      if (!(await held.held())) return { kind: "displaced" };
      misses = (await deps.probe(proxy.socketPath)) ? 0 : misses + 1;
      if (misses >= PROBE_MISSES) return { kind: "dead" };
      if (misses === 0) answered();
      const listening = await ResultAsync.fromPromise(
        held.runInTx((tx) => serve.heartbeat(tx, id)),
        loggableError,
      );
      if (listening.isErr()) {
        log.warn({ err: listening.error }, "egress listener heartbeat failed");
        // Under a lock still held, it only ages the row, which fails closed.
        return (await held.held()) ? null : { kind: "displaced" };
      }
      return listening.value ? null : { kind: "displaced" };
    };
    while (true) {
      await pause(timing.heartbeatMs, down);
      const end =
        isDown() ??
        (await abortable(beat(), down).catch((e: unknown) => {
          const cause = isDown();
          if (cause === null) throw e;
          return cause;
        }));
      if (end !== null) return end;
    }
  };

  /** Runs the listener for as long as the lock is held and nobody stops it. */
  const holding = async (held: HeldProxyLock) => {
    const id = instance ?? (await held.runInTx((tx) => serve.insertInstance(tx)));
    instance = id;
    const lost = await held.runInTx((tx) => deps.egress.failLostEgress(tx));
    if (lost > 0) log.warn({ lost }, "egress requests of an earlier process marked lost");
    let ca: EgressCa | null = null;
    let backoffMs = timing.minBackoffMs;
    /** Records the failure and waits; false when the row was no longer this holder's. */
    const failed = async (failure: EgressListenerFailure): Promise<boolean> => {
      state = { kind: "failed", failure };
      const recorded = await held.runInTx((tx) => serve.listenerFailed(tx, id, failure));
      await pause(backoffMs, signal);
      backoffMs = Math.min(backoffMs * 2, timing.maxBackoffMs);
      return recorded;
    };
    const start = async (): Promise<Result<EgressProxy, EgressListenerFailure>> => {
      const signing = await ResultAsync.fromPromise(
        // It waits for the bootstrap lock, which nothing bounds. Given up on,
        // it changes nothing: the proxy lock its transactions check is gone.
        ca === null ? abortable(deps.takeUpCa(held.runInTx), signal) : Promise.resolve(ca),
        (e) => because(e, "ca_unavailable"),
      );
      if (signing.isErr()) return err(signing.error);
      ca = signing.value;
      return ResultAsync.fromPromise(deps.start(ca, signal), (e) => because(e, "start_failed"));
    };
    while (!signal.aborted) {
      state = { kind: "starting" };
      await held.runInTx((tx) => serve.startListener(tx, id));
      const started = await start();
      if (signal.aborted) {
        if (started.isOk()) await started.value.close();
        return;
      }
      if (started.isErr()) {
        if (await failed(started.error)) continue;
        return;
      }
      const proxy = started.value;
      let end: ListenerEnd;
      try {
        if (!(await held.runInTx((tx) => serve.listenerListening(tx, id)))) return;
        state = { kind: "listening" };
        log.info({ socketPath: proxy.socketPath }, "skills egress proxy listening");
        // Not on listening: one that ends soon after each start would never wait longer.
        end = await watch(held, proxy, id, () => {
          backoffMs = timing.minBackoffMs;
        });
      } finally {
        await proxy.close();
      }
      const goOn = await match(end)
        .with({ kind: P.union("stopping", "displaced") }, async () => false)
        .with({ kind: "dead" }, () => {
          log.error("skills egress listener stopped answering; restarting it");
          return failed("probe_failed");
        })
        .with({ kind: "ended" }, ({ why }) => {
          log.error({ why }, "skills egress proxy ended by itself; restarting it");
          return failed("probe_failed");
        })
        .exhaustive();
      if (!goOn) return;
    }
  };

  /**
   * After the lock is gone, so that a write held up here keeps nobody else
   * from taking it; waited for, so that it never lands on a later hold's row.
   */
  const sayStopped = async () => {
    const id = instance;
    if (id !== null) await deps.runInTx((tx) => serve.listenerStopped(tx, id));
  };

  const running = (async () => {
    while (!signal.aborted) {
      try {
        const held = await deps.lock.tryTake();
        if (held !== null) {
          try {
            await holding(held);
          } finally {
            // Before the writes, which wait for a database that may be away.
            state = { kind: "waiting" };
            await held.release();
            await sayStopped();
          }
        }
      } catch (e) {
        log.error({ err: loggableError(e) }, "skills egress listener interrupted; trying again");
      }
      state = { kind: "waiting" };
      await pause(timing.lockPollMs, signal);
    }
    state = { kind: "stopped" };
  })();

  return {
    state: () => state,
    stop: async () => {
      stopping.abort();
      await running;
    },
  };
}
