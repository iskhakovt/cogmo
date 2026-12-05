/**
 * One integration file's flow layer on the shared dev server: a worker on the
 * file's task queue over the test bundle, a dispatcher over the given
 * functions, and a journal of what the handler workflows did. The bundle
 * carries the hold and fault interceptors.
 */

import { fileURLToPath } from "node:url";
import { err } from "neverthrow";
import { logger } from "../../logger.js";
import { fileTemporal } from "../../test/worker-temporal.js";
import { connectTemporal, type TemporalConnection } from "../client.js";
import { createRegistry, type RegisteredFunction } from "../flow/define.js";
import { createDispatcher, type Dispatcher } from "../flow/dispatcher.js";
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

/** Called while a lane's closing workflow task is held; the task completes when it resolves. */
type Hold = (command: ClosingCommand) => Promise<void>;

export interface FlowHarness {
  temporal: TemporalConnection;
  taskQueue: string;
  dispatcher: Dispatcher;
  journal: JournalEntry[];
  /** Plans for handler runs, by event id; an event with none runs at once and succeeds. */
  plans: Map<string, HandlerPlan>;
  /** Holds for lanes' closing workflow tasks, by lane id; each runs once. */
  holds: Map<string, Hold>;
  /** Job ids whose failure report the worker's dispatcher refuses as a contract error. */
  refusedReports: Set<string>;
  close(): Promise<void>;
}

const NO_PLAN: HandlerPlan = { sleepMs: 0, fail: null };

export async function startFlowHarness(
  functions: ReadonlyArray<RegisteredFunction>,
): Promise<FlowHarness> {
  const { address, namespace, taskQueue } = fileTemporal();
  const temporal = await connectTemporal({ address, namespace, logger });
  const dispatcher = createDispatcher({
    client: temporal.client.workflow,
    taskQueue,
    registry: createRegistry(functions),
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
    activities: { ...activities },
    workflowBundle: await bundleWorkflows({
      workflowsPath: fileURLToPath(new URL("./workflows.ts", import.meta.url)),
      interceptorModules: [
        fileURLToPath(new URL("./hold-interceptor.ts", import.meta.url)),
        fileURLToPath(new URL("./fault-interceptor.ts", import.meta.url)),
      ],
      logger,
    }),
    shutdownGraceTime: "1s",
    logger,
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
    async close() {
      worker.shutdown();
      await running;
      await temporal.close();
    },
  };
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
