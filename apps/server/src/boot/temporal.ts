/**
 * Orchestration on Temporal (design/orchestration-temporal.md): the
 * connection and its boot check, the function registry and its dispatcher, the
 * publisher every module emits through, and the worker `cogmo serve` runs.
 */

import { readFileSync } from "node:fs";
import { err, ok, type Result, ResultAsync } from "neverthrow";
import {
  type CheckNamespaceDeps,
  checkNamespace,
  describeOtherNamespace,
} from "../agent/cutover/check-namespace.js";
import type {
  NamespaceUnreadable,
  RebuildNamespace,
  TemporalUnusable,
} from "../agent/cutover/record-rebuild.js";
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
import { readNamespaceContents } from "../temporal/namespace-contents.js";
import { createPublisher } from "../temporal/publisher.js";
import { TASK_QUEUE } from "../temporal/task-queue.js";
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
    taskQueue: TASK_QUEUE,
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
 * describe a namespace seconds before it serves it, so a count can fail there.
 */
export function rebuildNamespace(temporal: CheckedTemporal): RebuildNamespace {
  return {
    id: temporal.namespaceId,
    contents: async () =>
      ResultAsync.fromPromise(
        readNamespaceContents(temporal, BOOT_PROBE_ATTEMPT_TIMEOUT_MS),
        (error): NamespaceUnreadable => ({
          kind: "namespace_unreadable",
          reason: describeError(error),
        }),
      ),
  };
}

/** {@link withTemporalClient} for `cogmo temporal rebuild`, the boot check's refusal as a value. */
export async function withRebuildNamespace<T>(
  use: (namespace: RebuildNamespace) => Promise<T>,
): Promise<Result<T, TemporalUnusable>> {
  const connected = await connectOrchestration(temporalTarget(), independentProbeContext()).then(
    (temporal) => ok(temporal),
    (error: unknown) => {
      if (!(error instanceof BootCheckError)) throw error;
      return err({ kind: "temporal_unusable" as const, reason: error.message });
    },
  );
  if (connected.isErr()) return err(connected.error);
  const temporal = connected.value;
  try {
    return ok(await use(rebuildNamespace(temporal)));
  } finally {
    await temporal.close();
  }
}

/**
 * A one-shot command's publisher over `functions`, on a connection that closes
 * once `publish` settles: `publish` must await every send it starts. A namespace
 * this database's work wasn't handed to is refused ({@link refuseOtherNamespace}),
 * so nothing starts in one that waits for its rebuild.
 */
export async function withPublisher(
  handover: CheckNamespaceDeps,
  functions: ReadonlyArray<RegisteredFunction>,
  publish: (publisher: EventPublisher) => Promise<void>,
): Promise<void> {
  await withTemporalClient(async (temporal) => {
    await refuseOtherNamespace(handover, temporal);
    await publish(createOrchestration(temporal, functions).publisher);
  });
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
  const schedules = await reconcileSchedules({
    schedules: temporal.client.schedule,
    taskQueue: TASK_QUEUE,
    registry,
  });
  logger.info(schedules, "temporal schedules reconciled");
  const worker = await createTemporalWorker({
    connection: temporal.connection,
    namespace: temporal.namespace,
    taskQueue: TASK_QUEUE,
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
  logger.info({ namespace: temporal.namespace, taskQueue: TASK_QUEUE }, "temporal worker running");
  return {
    stopped,
    async stop() {
      // A worker that failed has stopped already; `stopped` carries why.
      if (worker.getState() === "RUNNING") worker.shutdown();
      await stopped;
    },
  };
}
