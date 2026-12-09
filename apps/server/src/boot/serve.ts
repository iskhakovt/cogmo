/**
 * `cogmo serve` past bootstrap: start the Temporal worker, the web UI, the
 * connector server and the Inngest endpoint, run until one of them ends or a
 * shutdown is requested, then tear down what started.
 */

import type { Server, ServerResponse } from "node:http";
import { match } from "ts-pattern";
import { logger } from "../logger.js";
import type { ServeResources } from "./shutdown.js";
import type { RunningWorker } from "./temporal.js";

/** How `serve` takes Inngest's work: the connect-mode connection, or the HTTP server. */
export interface InngestEndpoint {
  /** Settles once the endpoint has stopped. */
  closed: Promise<void>;
  /** Stop taking work, and settle once in-flight work has finished. */
  close(): Promise<void>;
}

/**
 * Serve mode's endpoint: the listening HTTP server Inngest calls. Its close
 * refuses new connections and settles once the requests in flight finish.
 * `server.close()` leaves a connection that was mid-request open, kept alive
 * for the next request, so once closing, each response asks for
 * `Connection: close` while its headers are unsent, and each that finishes
 * closes the idle connections (`server.closeIdleConnections()`).
 */
export function httpEndpoint(server: Server): InngestEndpoint {
  const inFlight = new Set<ServerResponse>();
  const closing = { started: false };
  server.on("request", (_req, res: ServerResponse) => {
    inFlight.add(res);
    if (closing.started && !res.headersSent) res.setHeader("Connection", "close");
    res.once("close", () => {
      inFlight.delete(res);
      if (closing.started) setImmediate(() => server.closeIdleConnections());
    });
  });
  const closed = new Promise<void>((resolve) => server.once("close", () => resolve()));
  const close = async () => {
    if (!closing.started) {
      closing.started = true;
      for (const res of inFlight) if (!res.headersSent) res.setHeader("Connection", "close");
      server.close();
    }
    await closed;
  };
  return { closed, close };
}

/** What `serve` has started, for the teardown. */
export interface Started {
  worker: RunningWorker | null;
  web: ServeResources["web"];
  connectors: ServeResources["connectors"];
  inngest: InngestEndpoint | null;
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
  startInngest(boot: B): Promise<InngestEndpoint>;
  /** Stop the owed-event relay ahead of the drain, so no pass starts a publish during it. Bounded, and never rejects. */
  stopRelay(boot: B): Promise<void>;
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
 * Start each stage in turn and run until the Inngest endpoint stops, the
 * worker ends, or a shutdown is requested. Shutdown requests are handled from
 * the first line, so `serve` owns them for its whole run; the Inngest endpoint
 * must not take signals of its own. A stop during a stage's start ends `serve`
 * once that start returns, except the Inngest endpoint's, which `connect()`
 * can retry indefinitely: `serve` stops without it, and closes it if it
 * connects later. A shutdown request with the endpoint running first stops
 * the owed-event relay, then drains the endpoint (`drainInngest`). Every path, a stage that fails to start included, then
 * runs the teardown, which closes the Inngest endpoint within its bounds; a
 * worker failure rejects after the teardown.
 */
export async function runServe<B>(boot: B, stages: ServeStages<B>): Promise<void> {
  const shutdown = stages.listenForShutdown();
  const started: Started = { worker: null, web: null, connectors: null, inngest: null };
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
    const stop = Promise.race([requested, workerEnd]);
    if (!stopping()) started.web = await stages.startWebUi(boot);
    if (!stopping()) started.connectors = await stages.startConnectors(boot);
    if (!stopping()) started.inngest = await startUnlessStopped(stages.startInngest(boot), stop);
    if (started.inngest !== null) {
      await Promise.race([started.inngest.closed, stop]);
      if (ended.requested && ended.worker === null) {
        await stages.stopRelay(boot);
        await drainInngest(started.inngest, workerEnd);
      }
    }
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

/**
 * Stop taking Inngest work and wait for the runs in flight, with no deadline
 * of `serve`'s: the container's stop timeout bounds it. Everything they use
 * stays up meanwhile. A worker that ends during the wait ends it, and the
 * teardown's bounded close takes over: a run can't be trusted to finish with
 * the worker gone.
 */
async function drainInngest(inngest: InngestEndpoint, workerEnd: Promise<void>): Promise<void> {
  const drained = inngest.close().catch((err: unknown) => {
    logger.warn({ err }, "draining the inngest endpoint failed");
  });
  await Promise.race([drained, workerEnd]);
}

/**
 * The endpoint once it starts, or `null` when `stop` settles first; one that starts after is closed.
 * Residual: a late endpoint announces itself ready before `connect()` resolves, so the gateway can
 * dispatch a run before the close; that run dies with the process, as in any worker death.
 */
async function startUnlessStopped(
  starting: Promise<InngestEndpoint>,
  stop: Promise<void>,
): Promise<InngestEndpoint | null> {
  const first = await Promise.race([starting, stop.then(() => null)]);
  if (first === null) {
    void starting
      .then((late) => late.close())
      .catch((err: unknown) =>
        logger.warn({ err }, "the inngest endpoint that started after shutdown failed to close"),
      );
  }
  return first;
}
