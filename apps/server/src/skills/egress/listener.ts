import { setTimeout as sleep } from "node:timers/promises";
import { ResultAsync } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { ServeStore } from "../../serve/store/index.js";
import { loggableError } from "../../util/loggable-error.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { EgressCa, EgressProxy } from "./proxy.js";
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
  /** Before the first retry of a failed listener; each further one doubles it. */
  minBackoffMs: number;
  maxBackoffMs: number;
}

export interface EgressListenerDeps {
  lock: EgressProxyLock;
  runInTx: Transactor;
  serve: ServeStore;
  egress: Pick<SkillEgressStore, "failLostEgress">;
  /** The CA to sign with, read once in this process's life. */
  takeUpCa(): Promise<EgressCa>;
  start(ca: EgressCa): Promise<EgressProxy>;
  probe(port: number): Promise<boolean>;
  timing: EgressListenerTiming;
}

/** Where this process's listener stands. */
export type EgressListenerState =
  /** Another process holds the proxy, or the database is out of reach. */
  | { kind: "waiting" }
  | { kind: "starting" }
  | { kind: "listening" }
  | { kind: "failed"; failure: string }
  | { kind: "stopped" };

export interface EgressListener {
  state(): EgressListenerState;
  /** Closes the proxy, then gives the lock up. */
  stop(): Promise<void>;
}

/** Probes in a row a listener may miss: one can be lost to a full gate. */
const PROBE_MISSES = 2;

export function runEgressListener(deps: EgressListenerDeps): EgressListener {
  const { runInTx, serve, timing } = deps;
  const stopping = new AbortController();
  const { signal } = stopping;
  let state: EgressListenerState = { kind: "waiting" };
  let instance: string | null = null;
  let ca: EgressCa | null = null;

  /** Resolves early when stopping. */
  const pause = (ms: number) => sleep(ms, undefined, { signal }).catch(() => undefined);

  const start = async (): Promise<EgressProxy> => {
    ca ??= await deps.takeUpCa();
    return deps.start(ca);
  };

  /** Until the listener has to come down, and why. */
  const watch = async (
    held: HeldProxyLock,
    proxy: EgressProxy,
    id: string,
  ): Promise<"stopping" | "lock_lost" | "dead"> => {
    let misses = 0;
    while (true) {
      await pause(timing.heartbeatMs);
      if (signal.aborted) return "stopping";
      if (!(await held.held())) return "lock_lost";
      misses = (await deps.probe(proxy.port)) ? 0 : misses + 1;
      if (misses >= PROBE_MISSES) return "dead";
      // A missed heartbeat only ages the row, which fails closed.
      await runInTx((tx) => serve.heartbeat(tx, id)).catch((e: unknown) => {
        log.warn({ err: loggableError(e) }, "egress listener heartbeat failed");
      });
    }
  };

  const fail = async (id: string, failure: string) => {
    state = { kind: "failed", failure };
    log.error({ failure }, "skills egress listener failed; retrying");
    await runInTx((tx) => serve.listenerFailed(tx, id, failure));
  };

  /** Runs the listener for as long as the lock is held and nobody stops it. */
  const holding = async (held: HeldProxyLock) => {
    const id = instance ?? (await runInTx((tx) => serve.insertInstance(tx)));
    instance = id;
    const lost = await runInTx((tx) => deps.egress.failLostEgress(tx));
    if (lost > 0) log.warn({ lost }, "egress requests of an earlier process marked lost");
    let backoffMs = timing.minBackoffMs;
    const backOff = async () => {
      await pause(backoffMs);
      backoffMs = Math.min(backoffMs * 2, timing.maxBackoffMs);
    };
    try {
      while (!signal.aborted && (await held.held())) {
        state = { kind: "starting" };
        await runInTx((tx) => serve.startListener(tx, id));
        const started = await ResultAsync.fromPromise(start(), failureOf);
        if (started.isErr()) {
          await fail(id, started.error);
          await backOff();
          continue;
        }
        const proxy = started.value;
        let end: Awaited<ReturnType<typeof watch>>;
        try {
          await runInTx((tx) => serve.listenerListening(tx, id));
          state = { kind: "listening" };
          backoffMs = timing.minBackoffMs;
          log.info({ port: proxy.port }, "skills egress proxy listening");
          end = await watch(held, proxy, id);
        } finally {
          await proxy.close();
        }
        if (end !== "dead") return;
        await fail(id, "probe_failed");
        await backOff();
      }
    } finally {
      await runInTx((tx) => serve.listenerStopped(tx, id));
    }
  };

  const running = (async () => {
    while (!signal.aborted) {
      state = { kind: "waiting" };
      try {
        const held = await deps.lock.tryTake();
        if (held !== null) {
          try {
            await holding(held);
          } finally {
            await held.release();
          }
        }
      } catch (e) {
        log.error({ err: loggableError(e) }, "skills egress listener interrupted; trying again");
      }
      await pause(timing.lockPollMs);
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

/** What the heartbeat row says of a failed start: a code or a class, never the text. */
function failureOf(e: unknown): string {
  if (!(e instanceof Error)) return "unknown";
  return "code" in e && typeof e.code === "string" ? e.code : e.name;
}
