/**
 * Orchestration on Temporal while Inngest runs beside it
 * (design/orchestration-temporal.md → Migration plan): the connection and its
 * boot check, the function registry and its dispatcher, the publisher every
 * module emits through, and the worker `cogmo serve` runs.
 */

import { readFileSync } from "node:fs";
import {
  type CheckNamespaceDeps,
  checkNamespace,
  describeOtherNamespace,
} from "../agent/cutover/check-namespace.js";
import type { RebuildNamespace } from "../agent/cutover/record-rebuild.js";
import { turnAttemptKeys } from "../agent/handle-message/attempt-keys.js";
import { env } from "../env.js";
import type { EventPublisher } from "../inngest/durable.js";
import { inngest } from "../inngest/index.js";
import { logger } from "../logger.js";
import { connectTemporal, type TemporalConnection } from "../temporal/client.js";
import {
  createRegistry,
  type FunctionRegistry,
  type RegisteredFunction,
} from "../temporal/flow/define.js";
import {
  createDispatcher,
  type Dispatcher,
  FLOW_CAPS,
  type FlowWorkflowClient,
} from "../temporal/flow/dispatcher.js";
import { reconcileSchedules } from "../temporal/flow/schedules.js";
import { readNamespaceContents } from "../temporal/namespace-contents.js";
import { createDualPublisher } from "../temporal/publisher.js";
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
import { describeError } from "../util/describe-error.js";
import {
  BOOT_PROBE_ATTEMPT_TIMEOUT_MS,
  BootCheckError,
  type BootProbeContext,
  checkTemporal,
  independentProbeContext,
  type TemporalTarget,
} from "./checks.js";

/** A connection behind the boot check, and the id of the namespace it reaches. */
export interface CheckedTemporal extends TemporalConnection {
  namespaceId: string;
}

export interface Orchestration {
  temporal: CheckedTemporal;
  registry: FunctionRegistry;
  dispatcher: Dispatcher;
  /** Inngest and the dispatcher behind one `send`: what every module emits through. */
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
): Promise<CheckedTemporal> {
  const tls = temporalTlsOptions(target.tls, readFileSync);
  if (tls.isErr()) throw new BootCheckError(describeTemporalTlsError(tls.error));
  const { connection: temporal, namespaceId } = await checkTemporal(
    {
      connect: () =>
        connectTemporal({
          address: target.address,
          namespace: target.namespace,
          tls: tls.value,
          logger,
        }),
      describeNamespace: async ({ connection }, namespace) => {
        const { namespaceInfo } = await connection.withDeadline(
          Date.now() + BOOT_PROBE_ATTEMPT_TIMEOUT_MS,
          () => connection.workflowService.describeNamespace({ namespace }),
        );
        if (!namespaceInfo?.id) throw new Error("DescribeNamespace returned no namespace id");
        return namespaceInfo.id;
      },
      close: (opened) => opened.close(),
    },
    target,
    context,
  );
  const { connection, client, namespace } = temporal;
  return { connection, client, namespace, namespaceId, close: () => temporal.close() };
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
  temporal: CheckedTemporal,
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
    publisher: createDualPublisher({ inngest, dispatcher }),
  };
}

/** A client for a dispatcher asked only what it concerns: anything else is a bug. */
const UNCONNECTED: FlowWorkflowClient = {
  start: () => Promise.reject(new Error("the dispatcher is not connected to Temporal")),
  signalWithStart: () => Promise.reject(new Error("the dispatcher is not connected to Temporal")),
  getHandle: () => {
    throw new Error("the dispatcher is not connected to Temporal");
  },
};

/**
 * A one-shot command's publisher. It connects to Temporal, behind the boot
 * check, only for a batch a registered function concerns, and closes the
 * connection once `publish` settles; any other batch goes to Inngest alone. A
 * namespace this database's work wasn't handed to is refused
 * ({@link refuseOtherNamespace}), so nothing starts in one that waits for its
 * rebuild.
 * Residual: `publish` must await every send it starts; one that rejects while a
 * sibling send is in flight closes the connection under that send.
 */
export async function withPublisher(
  handover: CheckNamespaceDeps,
  functions: ReadonlyArray<RegisteredFunction>,
  publish: (publisher: EventPublisher) => Promise<void>,
): Promise<void> {
  const registry = createRegistry(functions);
  const { concerns } = createDispatcher({
    client: UNCONNECTED,
    taskQueue: env.TEMPORAL_TASK_QUEUE,
    registry,
    caps: FLOW_CAPS,
  });
  // The promise, not the connection, so overlapping sends share one connect.
  const opened: { temporal: Promise<CheckedTemporal> | null } = { temporal: null };
  const publisher: EventPublisher = {
    async send(events) {
      const batch = Array.isArray(events) ? events : [events];
      if (!batch.some((event) => concerns(event.name))) return inngest.send(events);
      opened.temporal ??= connectOrchestration(temporalTarget(), independentProbeContext());
      const temporal = await opened.temporal;
      await refuseOtherNamespace(handover, temporal);
      return createOrchestration(temporal, functions).publisher.send(events);
    },
  };
  try {
    await publish(publisher);
  } finally {
    // A failed connect has nothing to close; the send that awaited it rejected with why.
    const temporal = await opened.temporal?.catch(() => null);
    await temporal?.close();
  }
}

/** Throw the boot's refusal when this database's work was handed to another namespace. */
export async function refuseOtherNamespace(
  handover: CheckNamespaceDeps,
  { namespaceId }: Pick<CheckedTemporal, "namespaceId">,
): Promise<void> {
  const checked = await checkNamespace(handover, namespaceId);
  if (checked.isErr()) throw new BootCheckError(describeOtherNamespace(checked.error));
}

/**
 * A one-shot command's Temporal connection: opened behind the boot check,
 * handed to `use`, and closed once `use` settles.
 */
export async function withTemporalClient<T>(
  use: (temporal: CheckedTemporal) => Promise<T>,
): Promise<T> {
  const temporal = await connectOrchestration(temporalTarget(), independentProbeContext());
  try {
    return await use(temporal);
  } finally {
    await temporal.close();
  }
}

/**
 * The namespace `cogmo temporal rebuild` is connected to. A frontend can
 * describe a namespace seconds before it serves it, so a failed count reads as
 * a refusal that says to run again.
 */
export function rebuildNamespace(temporal: CheckedTemporal): RebuildNamespace {
  return {
    id: temporal.namespaceId,
    contents: async () => {
      try {
        return await readNamespaceContents(temporal, BOOT_PROBE_ATTEMPT_TIMEOUT_MS);
      } catch (err) {
        throw new BootCheckError(
          `Temporal couldn't count what namespace "${temporal.namespace}" holds ` +
            `(${describeError(err)}). A namespace created moments ago takes a few seconds to ` +
            "answer: run `cogmo temporal rebuild` again.",
        );
      }
    },
  };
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
