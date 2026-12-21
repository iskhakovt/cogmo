import type { Logger } from "pino";
import { turnAttemptKeys } from "../agent/handle-message/attempt-keys.js";
import type { RuntimeDeps } from "../boot/stages.js";
import type { Orchestration } from "../boot/temporal.js";
import { logger } from "../logger.js";
import { createTemporalWorker, productionWorkflowBundle } from "../temporal/worker.js";
import { fileTemporal } from "./worker-temporal.js";

/** A running worker; `stop` shuts it down and waits for it. */
export interface FileWorker {
  stop(): Promise<void>;
}

/**
 * The worker `cogmo serve` runs, on this integration file's task queue,
 * without its Schedule reconcile, which would delete the Schedules of other
 * files sharing the namespace. `opts.logger` takes the worker's lines, its
 * attempt lines among them, in place of the app's logger.
 */
export async function startFileWorker(
  app: {
    orchestration: Pick<Orchestration, "temporal" | "dispatcher" | "publisher">;
    temporalActivities: RuntimeDeps["temporalActivities"];
  },
  opts: { logger?: Logger } = {},
): Promise<FileWorker> {
  const workerLogger = opts.logger ?? logger;
  const { temporal, dispatcher, publisher } = app.orchestration;
  const worker = await createTemporalWorker({
    connection: temporal.connection,
    namespace: temporal.namespace,
    taskQueue: fileTemporal().taskQueue,
    dispatcher,
    publisher,
    activities: app.temporalActivities,
    workflowBundle: await productionWorkflowBundle(workerLogger),
    shutdownGraceTime: "1s",
    logger: workerLogger,
    sinks: {},
    attemptKeys: turnAttemptKeys,
  });
  const running = worker.run();
  return {
    async stop() {
      worker.shutdown();
      await running;
    },
  };
}
