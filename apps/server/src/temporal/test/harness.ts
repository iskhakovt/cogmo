/**
 * One integration file's flow layer on the shared dev server: a worker on the
 * file's task queue over the test bundle, a dispatcher over the given
 * functions, and a journal of what the handler workflows did. The bundle
 * carries the hold and fault interceptors; a domain workflow's activities
 * come in `options.activities`.
 */

import { writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { err } from "neverthrow";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import { fileTemporal } from "../../test/worker-temporal.js";
import { activityGroups } from "../activity-groups.js";
import { connectTemporal, type TemporalConnection } from "../client.js";
import type { DefinedEvent, EventPublisher } from "../event-publisher.js";
import { createRegistry, type RegisteredFunction } from "../flow/define.js";
import { createDispatcher, type Dispatcher } from "../flow/dispatcher.js";
import { reconcileSchedules } from "../flow/schedules.js";
import type { FlowCaps } from "../flow/types.js";
import { createPublisher } from "../publisher.js";
import { bundleWorkflows, createTemporalWorker } from "../worker.js";
import type { HandlerPlan, TestActivities } from "./handlers.workflow.js";
import type { ClosingCommand } from "./hold-interceptor.js";

export interface JournalEntry {
  workflowId: string;
  eventId: string;
  data: unknown;
  mark: "begin" | "end";
  at: number;
}

/** Called while a closing workflow task is held; the task completes when it resolves. */
type Hold = (command: ClosingCommand) => Promise<void>;

export interface FlowHarness {
  temporal: TemporalConnection;
  taskQueue: string;
  dispatcher: Dispatcher;
  journal: JournalEntry[];
  /** Plans for handler runs, by event id; an event with none runs at once and succeeds. */
  plans: Map<string, HandlerPlan>;
  /** Holds for lanes' and windows' closing workflow tasks, by workflow id; each runs once. */
  holds: Map<string, Hold>;
  /** Job ids whose failure report the worker's dispatcher refuses as a contract error. */
  refusedReports: Set<string>;
  /** What workflows published, whether or not a function concerns it. */
  published: DefinedEvent[];
  /** Publishes still to reject, one per send, before any is accepted. */
  publishFaults: { remaining: number };
  close(): Promise<void>;
}

export interface FlowHarnessOptions {
  /** Domain activities the worker registers beside the test handlers'. */
  activities?: Readonly<Record<string, (...args: never[]) => Promise<unknown>>>;
  /** Where the worker and its workflows log, in place of the process's logger. */
  logger?: typeof logger;
  /** A namespace of the test's own, in place of its worker slot's, which files share. */
  namespace?: string;
}

const NO_PLAN: HandlerPlan = { sleepMs: 0, fail: null };

export async function startFlowHarness(
  functions: ReadonlyArray<RegisteredFunction>,
  caps: FlowCaps,
  options: FlowHarnessOptions = {},
): Promise<FlowHarness> {
  const { address, taskQueue, ...file } = fileTemporal();
  const namespace = options.namespace ?? file.namespace;
  const workerLogger = options.logger ?? logger;
  const temporal = await connectTemporal({ address, namespace, tls: null, logger });
  const dispatcher = createDispatcher({
    client: temporal.client.workflow,
    taskQueue,
    registry: createRegistry(functions),
    caps,
  });
  const journal: JournalEntry[] = [];
  const plans = new Map<string, HandlerPlan>();
  const holds = new Map<string, Hold>();
  const refusedReports = new Set<string>();
  const workerDispatcher: Dispatcher = {
    ...dispatcher,
    emit: (events) => {
      const refused = events.find(
        (event) => event.name === "flow/function.failed" && refusedReports.has(event.data.jobId),
      );
      if (refused === undefined) return dispatcher.emit(events);
      return Promise.resolve(
        err({ kind: "invalid_event", event: refused.name, issues: "refused by the test" }),
      );
    },
  };
  const published: DefinedEvent[] = [];
  const publishFaults = { remaining: 0 };
  const dispatching = createPublisher({ dispatcher: workerDispatcher });
  const publisher: EventPublisher = {
    send: async (events) => {
      if (publishFaults.remaining > 0) {
        publishFaults.remaining--;
        throw new Error("publisher unreachable (test fault)");
      }
      published.push(...(Array.isArray(events) ? events : [events]));
      await dispatching.send(events);
    },
  };
  const activities: TestActivities = {
    begin: async ({ workflowId, eventId, data }) => {
      journal.push({ workflowId, eventId, data, mark: "begin", at: Date.now() });
      return plans.get(eventId) ?? NO_PLAN;
    },
    end: async ({ workflowId }) => {
      journal.push({ workflowId, eventId: "", data: null, mark: "end", at: Date.now() });
    },
  };
  const worker = await createTemporalWorker({
    connection: temporal.connection,
    namespace,
    taskQueue,
    dispatcher: workerDispatcher,
    publisher,
    activities: activityGroups(options.activities ?? {}, activities),
    workflowBundle: await bundleWorkflows({
      workflowsPath: fileURLToPath(new URL("./workflows.ts", import.meta.url)),
      interceptorModules: [
        fileURLToPath(new URL("./hold-interceptor.ts", import.meta.url)),
        fileURLToPath(new URL("./fault-interceptor.ts", import.meta.url)),
      ],
      logger,
    }),
    shutdownGraceTime: "1s",
    logger: workerLogger,
    sinks: {
      hold: {
        closing: {
          fn: async (info, command: ClosingCommand) => {
            const hold = holds.get(info.workflowId);
            holds.delete(info.workflowId);
            await hold?.(command);
          },
          callDuringReplay: false,
        },
      },
    },
  });
  const running = worker.run();
  return {
    temporal,
    taskQueue,
    dispatcher,
    journal,
    plans,
    holds,
    refusedReports,
    published,
    publishFaults,
    async close() {
      worker.shutdown();
      await running;
      await temporal.close();
    },
  };
}

/**
 * Under `RECORD=1`, write the history of `workflowId`'s run (its latest, or
 * the one with `status`) as `test/fixtures/temporal/<name>.history.json`, for
 * the replay test.
 */
export async function recordHistory(
  flow: FlowHarness,
  name: string,
  workflowId: string,
  status: "CONTINUED_AS_NEW" | null,
): Promise<void> {
  if (process.env.RECORD !== "1") return;
  const client = flow.temporal.client.workflow;
  let runId: string | undefined;
  if (status !== null) {
    for await (const run of client.list({ query: `WorkflowId = "${workflowId}"` })) {
      if (run.status.name === status) runId = run.runId;
    }
    if (runId === undefined) throw new Error(`${workflowId} has no ${status} run`);
  }
  const history = await client.getHandle(workflowId, runId).fetchHistory();
  // The SDK's default identity, `<pid>@<host>`, names the recording machine in
  // every event and sticky queue, and a failure's stack trace holds its paths.
  const json = historyToJSON(history)
    .replaceAll(`${process.pid}@${hostname()}`, "recorder")
    .replaceAll(/("stackTrace":\s*)"(?:[^"\\]|\\.)*"/g, '$1""');
  writeFileSync(
    new URL(`../../../test/fixtures/temporal/${name}.history.json`, import.meta.url),
    `${json}\n`,
  );
}

/** A history as text, every payload's bytes decoded, so content in any payload shows. */
export function readableHistory(history: Parameters<typeof historyToJSON>[0]): string {
  const decoded: unknown = JSON.parse(historyToJSON(history), (key, value: unknown) =>
    key === "data" && typeof value === "string"
      ? Buffer.from(value, "base64").toString("utf8")
      : value,
  );
  return JSON.stringify(decoded);
}

/** Poll `predicate` every 25 ms until it holds, failing after `timeoutMs`. */
export async function until(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await wait(25);
  }
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The journal's begin entries for workflows whose id starts with `prefix`, in order. */
export function begun(journal: ReadonlyArray<JournalEntry>, prefix: string): JournalEntry[] {
  return journal.filter((entry) => entry.mark === "begin" && entry.workflowId.startsWith(prefix));
}

/**
 * Start a run of the cron function `fn` now, through its Schedule on the
 * harness's task queue, and wait for it to close. Its Schedule never fires on
 * its own; `deleteSchedules` removes it.
 */
export async function runCronOnce(
  flow: FlowHarness,
  fn: RegisteredFunction,
): Promise<{ workflowId: string; result: Promise<unknown> }> {
  if (fn.cron === null) throw new Error(`${fn.id} has no cron`);
  await reconcileSchedules({
    schedules: flow.temporal.client.schedule,
    taskQueue: flow.taskQueue,
    registry: createRegistry([{ ...fn, cron: { schedule: "0 0 1 1 *", paused: false } }]),
  });
  const client = flow.temporal.client.workflow;
  const runs = async (): Promise<string[]> => {
    const ids: string[] = [];
    for await (const run of client.list({ query: `WorkflowId STARTS_WITH "cron:${fn.id}-"` }))
      ids.push(run.workflowId);
    return ids;
  };
  const before = new Set(await runs());
  // A run's id carries its start time to the second: two triggers within one
  // second name one workflow, and the second start is refused.
  await wait(1050 - (Date.now() % 1000));
  await flow.temporal.client.schedule.getHandle(`cron:${fn.id}`).trigger();
  let workflowId: string | undefined;
  await until(async () => {
    workflowId = (await runs()).find((id) => !before.has(id));
    return workflowId !== undefined;
  }, 15_000);
  const id = expectDefined(workflowId, `${fn.id}'s run`);
  return { workflowId: id, result: client.getHandle(id).result() };
}

/** Delete every `cron:` Schedule in the namespace. */
export async function deleteSchedules(flow: FlowHarness): Promise<void> {
  await reconcileSchedules({
    schedules: flow.temporal.client.schedule,
    taskQueue: flow.taskQueue,
    registry: createRegistry([]),
  });
}
