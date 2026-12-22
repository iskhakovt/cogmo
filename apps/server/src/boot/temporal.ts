/**
 * Orchestration on Temporal (design/orchestration-temporal.md): the
 * connection and its boot check, the function registry and its dispatcher, the
 * publisher every module emits through, and the worker `cogmo serve` runs.
 */

import { readFileSync } from "node:fs";
import { turnAttemptKeys } from "../agent/handle-message/attempt-keys.js";
import { env } from "../env.js";
import { logger } from "../logger.js";
import { connectTemporal, type TemporalConnection } from "../temporal/client.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import {
  createRegistry,
  type FunctionRegistry,
  type RegisteredFunction,
} from "../temporal/flow/define.js";
import { createDispatcher, type Dispatcher, FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import { reconcileSchedules } from "../temporal/flow/schedules.js";
import { createPublisher } from "../temporal/publisher.js";
import {
  describeTemporalTlsError,
  type TemporalTlsEnv,
  temporalTlsOptions,
} from "../temporal/tls.js";
import {
  createTemporalWorker,
  productionWorkflowBundle,
  type TemporalWorkerOptions,
} from "../temporal/worker.js";
import {
  BOOT_PROBE_ATTEMPT_TIMEOUT_MS,
  BootCheckError,
  type BootProbeContext,
  checkTemporal,
  independentProbeContext,
  type TemporalTarget,
} from "./checks.js";

export interface Orchestration {
  temporal: TemporalConnection;
  registry: FunctionRegistry;
  dispatcher: Dispatcher;
  /** What every module emits through. */
  publisher: EventPublisher;
}

/** Where Temporal is, and how to secure the connection to it. */
export interface OrchestrationTarget extends TemporalTarget {
  tls: TemporalTlsEnv;
}

/**
 * Connect to Temporal and check the namespace exists, within the boot probes'
 * deadline. A TLS file that can't be used fails at once, before connecting.
 */
export async function connectOrchestration(
  target: OrchestrationTarget,
  context: BootProbeContext,
): Promise<TemporalConnection> {
  const tls = temporalTlsOptions(target.tls, readFileSync);
  if (tls.isErr()) throw new BootCheckError(describeTemporalTlsError(tls.error));
  return checkTemporal(
    {
      connect: () =>
        connectTemporal({
          address: target.address,
          namespace: target.namespace,
          tls: tls.value,
          logger,
        }),
      describeNamespace: async ({ connection }, namespace) => {
        await connection.withDeadline(Date.now() + BOOT_PROBE_ATTEMPT_TIMEOUT_MS, () =>
          connection.workflowService.describeNamespace({ namespace }),
        );
      },
      close: (temporal) => temporal.close(),
    },
    target,
    context,
  );
}

/** Where `cogmo serve` and the one-shot commands reach Temporal. */
export function temporalTarget(): OrchestrationTarget {
  return {
    address: env.TEMPORAL_ADDRESS,
    namespace: env.TEMPORAL_NAMESPACE,
    tls: {
      TEMPORAL_TLS: env.TEMPORAL_TLS,
      TEMPORAL_TLS_CA_FILE: env.TEMPORAL_TLS_CA_FILE,
      TEMPORAL_TLS_CERT_FILE: env.TEMPORAL_TLS_CERT_FILE,
      TEMPORAL_TLS_KEY_FILE: env.TEMPORAL_TLS_KEY_FILE,
      TEMPORAL_TLS_SERVER_NAME: env.TEMPORAL_TLS_SERVER_NAME,
    },
  };
}

export function createOrchestration(
  temporal: TemporalConnection,
  functions: ReadonlyArray<RegisteredFunction>,
): Orchestration {
  const registry = createRegistry(functions);
  const dispatcher = createDispatcher({
    client: temporal.client.workflow,
    taskQueue: env.TEMPORAL_TASK_QUEUE,
    registry,
    caps: FLOW_CAPS,
  });
  return {
    temporal,
    registry,
    dispatcher,
    publisher: createPublisher({ dispatcher }),
  };
}

/**
 * A one-shot command's Temporal connection: opened behind the boot check,
 * handed to `use`, and closed once `use` settles.
 */
export async function withTemporalClient<T>(
  use: (temporal: TemporalConnection) => Promise<T>,
): Promise<T> {
  const temporal = await connectOrchestration(temporalTarget(), independentProbeContext());
  try {
    return await use(temporal);
  } finally {
    await temporal.close();
  }
}

/**
 * A one-shot command's publisher over `functions`, on a connection that closes
 * once `publish` settles: `publish` must await every send it starts.
 */
export async function withPublisher(
  functions: ReadonlyArray<RegisteredFunction>,
  publish: (publisher: EventPublisher) => Promise<void>,
): Promise<void> {
  await withTemporalClient((temporal) =>
    publish(createOrchestration(temporal, functions).publisher),
  );
}

/** The in-process worker, running. */
export interface RunningWorker {
  /** Settles once the worker has stopped; rejects when it fails. */
  stopped: Promise<void>;
  /** Stop polling, give in-flight activities the grace time, and wait for the worker to stop. */
  stop(): Promise<void>;
}

/**
 * Reconcile Schedules with the registry, then start the worker over the
 * production workflows, the flow layer's activities and `activities`.
 */
export async function startTemporalWorker(
  orchestration: Orchestration,
  activities: TemporalWorkerOptions["activities"],
  shutdownGraceMs: number,
): Promise<RunningWorker> {
  const { temporal, registry, dispatcher, publisher } = orchestration;
  const taskQueue = env.TEMPORAL_TASK_QUEUE;
  const schedules = await reconcileSchedules({
    schedules: temporal.client.schedule,
    taskQueue,
    registry,
  });
  logger.info(schedules, "temporal schedules reconciled");
  const worker = await createTemporalWorker({
    connection: temporal.connection,
    namespace: temporal.namespace,
    taskQueue,
    dispatcher,
    publisher,
    activities,
    workflowBundle: await productionWorkflowBundle(logger),
    shutdownGraceTime: shutdownGraceMs,
    logger,
    sinks: {},
    attemptKeys: turnAttemptKeys,
  });
  const stopped = worker.run();
  logger.info({ namespace: temporal.namespace, taskQueue }, "temporal worker running");
  return {
    stopped,
    async stop() {
      // A worker that failed has stopped already; `stopped` carries why.
      if (worker.getState() === "RUNNING") worker.shutdown();
      await stopped;
    },
  };
}
