/**
 * `cogmo serve` past bootstrap: start the Temporal worker, the web UI and the
 * connector server, run until the worker ends or a shutdown is requested, then
 * tear down what started.
 */

import { match } from "ts-pattern";
import { logger } from "../logger.js";
import type { ServeResources } from "./shutdown.js";
import type { RunningWorker } from "./temporal.js";

/** What `serve` has started, for the teardown. */
export interface Started {
  worker: RunningWorker | null;
  web: ServeResources["web"];
  connectors: ServeResources["connectors"];
}

/** Requests to shut down, such as signals. */
export interface ShutdownRequests {
  /** Settles on the first request. */
  requested: Promise<void>;
  /** Stop listening. */
  dispose(): void;
}

export interface ServeStages<B> {
  listenForShutdown(): ShutdownRequests;
  startWorker(boot: B): Promise<RunningWorker>;
  startWebUi(boot: B): Promise<NonNullable<ServeResources["web"]>>;
  startConnectors(boot: B): Promise<ServeResources["connectors"]>;
  /** Bounded, and never rejects. */
  teardown(boot: B, started: Started): Promise<void>;
}

type WorkerEnd = { kind: "stopped" } | { kind: "failed"; error: unknown };

const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

/**
 * SIGTERM and SIGINT as shutdown requests. The first one received removes
 * both handlers, so a second signal ends the process by its default action,
 * mid-teardown.
 */
export function listenForSignals(
  target: Pick<NodeJS.EventEmitter, "on" | "off">,
): ShutdownRequests {
  const { promise, resolve } = Promise.withResolvers<void>();
  const dispose = () => {
    for (const signal of SHUTDOWN_SIGNALS) target.off(signal, onSignal);
  };
  const onSignal = () => {
    dispose();
    resolve();
  };
  for (const signal of SHUTDOWN_SIGNALS) target.on(signal, onSignal);
  return { requested: promise, dispose };
}

/**
 * Start each stage in turn and run until the worker ends or a shutdown is
 * requested. Shutdown requests are handled from the first line, so `serve`
 * owns them for its whole run. A stop during a stage's start ends `serve` once
 * that start returns. Every path, a stage that fails to start included, runs
 * the teardown; a worker failure rejects after it.
 */
export async function runServe<B>(boot: B, stages: ServeStages<B>): Promise<void> {
  const shutdown = stages.listenForShutdown();
  const started: Started = { worker: null, web: null, connectors: null };
  const ended: { worker: WorkerEnd | null; requested: boolean } = {
    worker: null,
    requested: false,
  };
  const requested = shutdown.requested.then(() => {
    ended.requested = true;
  });
  const stopping = () => ended.worker !== null || ended.requested;
  try {
    const worker = await stages.startWorker(boot);
    started.worker = worker;
    const workerEnd = worker.stopped
      .then(
        (): WorkerEnd => ({ kind: "stopped" }),
        (error: unknown): WorkerEnd => ({ kind: "failed", error }),
      )
      .then((end) => {
        ended.worker = end;
      });
    if (!stopping()) started.web = await stages.startWebUi(boot);
    if (!stopping()) started.connectors = await stages.startConnectors(boot);
    if (!stopping()) logger.info("cogmo ready — use `pnpm console` to interact");
    await Promise.race([requested, workerEnd]);
  } finally {
    await stages.teardown(boot, started);
    shutdown.dispose();
  }
  const end = ended.worker;
  if (end === null) return;
  match(end)
    .with({ kind: "stopped" }, () => undefined)
    .with({ kind: "failed" }, ({ error }) => {
      throw error;
    })
    .exhaustive();
}
