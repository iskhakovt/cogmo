/**
 * `cogmo serve` past bootstrap: start the Temporal worker, the web UI, the
 * connector server and the Inngest endpoint, run until one of them ends, then
 * tear down what started.
 */

import { match } from "ts-pattern";
import type { ServeResources } from "./shutdown.js";
import type { RunningWorker } from "./temporal.js";

/** How `serve` takes Inngest's work: the connect-mode connection, or the HTTP server. */
export interface InngestEndpoint {
  /** Settles once the endpoint stops on its own: a signal, or a lost connection. */
  closed: Promise<void>;
  /** Stop taking work. */
  close(): Promise<void>;
}

/** What `serve` has started, for the teardown. */
export interface Started {
  worker: RunningWorker | null;
  web: ServeResources["web"];
  connectors: ServeResources["connectors"];
}

export interface ServeStages<B> {
  startWorker(boot: B): Promise<RunningWorker>;
  startWebUi(boot: B): Promise<NonNullable<ServeResources["web"]>>;
  startConnectors(boot: B): Promise<ServeResources["connectors"]>;
  startInngest(boot: B): Promise<InngestEndpoint>;
  teardown(boot: B, started: Started): Promise<void>;
}

type WorkerEnd = { kind: "stopped" } | { kind: "failed"; error: unknown };

/**
 * Start each stage in turn and run until the Inngest endpoint or the worker
 * ends. The worker's end is handled from the moment it runs: one during a
 * later stage's start ends `serve` once that start returns, and one after
 * Inngest starts closes the endpoint, so Inngest stops handing work to a
 * process going down. Every path, a stage that fails to start included, tears
 * down what started; a worker failure rejects after the teardown.
 */
export async function runServe<B>(boot: B, stages: ServeStages<B>): Promise<void> {
  const started: Started = { worker: null, web: null, connectors: null };
  const ended: { worker: WorkerEnd | null } = { worker: null };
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
        return end;
      });
    started.web = await stages.startWebUi(boot);
    if (ended.worker === null) started.connectors = await stages.startConnectors(boot);
    if (ended.worker === null) {
      const inngest = await stages.startInngest(boot);
      const first = await Promise.race([inngest.closed.then(() => null), workerEnd]);
      if (first !== null) await inngest.close();
    }
  } finally {
    await stages.teardown(boot, started);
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
