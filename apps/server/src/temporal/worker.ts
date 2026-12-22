/**
 * The in-process Temporal worker: the flow layer's activities beside the
 * domain's, over one prebuilt workflow bundle.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Duration } from "@temporalio/common";
import { bundleWorkflowCode, type NativeConnection, Worker } from "@temporalio/worker";
import type { Logger } from "pino";
import type { EventPublisher } from "../inngest/durable.js";
import { type ActivityGroup, activityGroups, mergeActivityGroups } from "./activity-groups.js";
import { type AttemptKeyExtractor, logActivityAttempts } from "./attempt-log.js";
import { temporalLogger } from "./client.js";
import { createFlowActivities } from "./flow/activities.js";
import type { Dispatcher } from "./flow/dispatcher.js";
import { scrubActivityFailures } from "./scrub-failures.js";
import { traceActivityAttempts } from "./trace-activities.js";

/** The source of the production bundle's entry. */
export const WORKFLOWS_ENTRY = fileURLToPath(new URL("./workflows.ts", import.meta.url));

type WorkflowBundle = { code: string } | { codePath: string };

/** Bundle workflow code once: at build time for production, at boot from source, once per file in tests. */
export async function bundleWorkflows(options: {
  workflowsPath: string;
  interceptorModules: string[];
  logger: Logger;
}): Promise<{ code: string }> {
  const { code } = await bundleWorkflowCode({
    workflowsPath: options.workflowsPath,
    workflowInterceptorModules: options.interceptorModules,
    logger: temporalLogger(options.logger),
  });
  return { code };
}

/** The build's step: bundle the production workflows into `outDir`, beside the bundled server. */
export async function writeWorkflowBundle(outDir: string, logger: Logger): Promise<void> {
  const { code } = await bundleWorkflows({
    workflowsPath: WORKFLOWS_ENTRY,
    interceptorModules: [],
    logger,
  });
  // Read by `productionWorkflowBundle`, from the bundle that holds it.
  await writeFile(join(outDir, "workflow-bundle.js"), code);
}

/**
 * The production workflows: the build's bundle beside this module, or a fresh
 * bundle when the server runs from source. A worker given a bundle never
 * loads the bundler.
 */
export async function productionWorkflowBundle(logger: Logger): Promise<WorkflowBundle> {
  if (!import.meta.url.endsWith(".ts")) {
    return { codePath: fileURLToPath(new URL("./workflow-bundle.js", import.meta.url)) };
  }
  return bundleWorkflows({ workflowsPath: WORKFLOWS_ENTRY, interceptorModules: [], logger });
}

export interface TemporalWorkerOptions {
  connection: NativeConnection;
  namespace: string;
  taskQueue: string;
  dispatcher: Dispatcher;
  /** What every module emits through; a workflow's `emit` publishes through it too. */
  publisher: EventPublisher;
  /** The domain's activities. A name two groups define, the flow layer's among them, is refused. */
  activities: ReadonlyArray<ActivityGroup>;
  workflowBundle: WorkflowBundle;
  /** How long in-flight activities get to finish once shutdown starts. */
  shutdownGraceTime: Duration;
  logger: Logger;
  /** Sinks the bundle's interceptors call; tests use them to hold a workflow task. */
  sinks: NonNullable<Parameters<typeof Worker.create>[0]["sinks"]>;
  /** The domain keys each attempt's log lines carry; absent, they carry the activity's ids only. */
  attemptKeys?: AttemptKeyExtractor;
}

export type TemporalWorker = Pick<Worker, "run" | "shutdown" | "getState">;

export async function createTemporalWorker(
  options: TemporalWorkerOptions,
): Promise<TemporalWorker> {
  const flowActivities = createFlowActivities({
    publisher: options.publisher,
    dispatcher: options.dispatcher,
    logger: options.logger,
  });
  return Worker.create({
    connection: options.connection,
    namespace: options.namespace,
    taskQueue: options.taskQueue,
    workflowBundle: options.workflowBundle,
    activities: mergeActivityGroups([...options.activities, ...activityGroups(flowActivities)]),
    sinks: options.sinks,
    // The attempt log and the span wrap the scrub, so both record the scrubbed
    // failure; the span is outermost, so the attempt's lines carry its trace id.
    interceptors: {
      activity: [
        traceActivityAttempts,
        logActivityAttempts(options.logger, options.attemptKeys),
        scrubActivityFailures(options.logger),
      ],
    },
    shutdownGraceTime: options.shutdownGraceTime,
    // One process with modest work: a handful of concurrent turns, each mostly waiting on I/O.
    maxConcurrentWorkflowTaskExecutions: 10,
    maxConcurrentActivityTaskExecutions: 50,
    maxConcurrentLocalActivityExecutions: 50,
    maxCachedWorkflows: 500,
  });
}
