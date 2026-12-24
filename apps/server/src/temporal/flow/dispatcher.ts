/**
 * The event bus Temporal lacks (design/orchestration-temporal.md → Event
 * fan-out). It stores nothing: every workflow id it starts, signals or
 * cancels derives from the event's id or a key in its data, so a retried
 * fan-out lands on the same workflows.
 */

import { createHash } from "node:crypto";
import {
  type WorkflowClient,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from "@temporalio/client";
import { err, ok, type Result } from "neverthrow";
import type { FunctionRegistry, RegisteredFunction } from "./define.js";
import { parseEventData } from "./events.js";
import type { laneWorkflow } from "./lane.workflow.js";
import { arriveSignal, cancelSignal, enqueueSignal, wakeSignal } from "./messages.js";
import type { FlowCaps, FlowEvent, Job, WindowArrival } from "./types.js";
import type { debounceWindowWorkflow } from "./window.workflow.js";

export type DispatchError =
  | { kind: "missing_id"; event: string }
  | { kind: "invalid_event"; event: string; issues: string }
  | { kind: "unknown_function"; functionId: string };

/** An event as a publisher hands it over, its id not yet checked. */
export interface CandidateEvent {
  name: string;
  id?: string | undefined;
  data: unknown;
}

export interface Dispatcher {
  /** Whether any function is triggered or cancelled by events of this name. */
  concerns(name: string): boolean;
  /** The first contract error among the events, an id missing or data its schema rejects; dispatches nothing. */
  check(events: ReadonlyArray<CandidateEvent>): Promise<Result<void, DispatchError>>;
  /** Cancel what each event cancels, then trigger what it triggers, with the data its schema declares. */
  emit(events: ReadonlyArray<FlowEvent>): Promise<Result<void, DispatchError>>;
  /**
   * Start or enqueue one function's run for an event, past its debounce
   * window; under `runKey` when an orderless window names the run.
   */
  startRun(
    functionId: string,
    event: FlowEvent,
    runKey?: string,
  ): Promise<Result<void, DispatchError>>;
}

export type FlowWorkflowClient = Pick<WorkflowClient, "start" | "signalWithStart" | "getHandle">;

export interface DispatcherDeps {
  client: FlowWorkflowClient;
  taskQueue: string;
  registry: FunctionRegistry;
  /** What new lanes and windows branch on; a running one keeps the caps it started with. */
  caps: FlowCaps;
}

/** The caps a deployment runs with. */
export const FLOW_CAPS: FlowCaps = {
  lane: { jobsPerRun: 200, signalsPerRun: 2_000, backlogAlarm: 1_000, carryLimitBytes: 1_500_000 },
  window: { signalsPerRun: 2_000 },
};

/** Longest workflow id the dispatcher emits; the server's columns hold 255. */
const MAX_WORKFLOW_ID = 200;

/** Marks a hashed rest. A literal rest that starts with it is hashed too, so no literal reads as a digest. */
const HASHED = "#";

/** `<prefix>:<rest>`, with `rest` replaced by `#<sha256>` when the id would pass 200 characters. */
export function flowWorkflowId(prefix: string, rest: string): string {
  const id = `${prefix}:${rest}`;
  if (id.length <= MAX_WORKFLOW_ID && !rest.startsWith(HASHED)) return id;
  return `${prefix}:${HASHED}${createHash("sha256").update(rest).digest("hex")}`;
}

/** Starts a cron tick job's rest. A literal rest starting with `#` becomes `#<sha256>`, so no trigger's key reaches it. */
const CRON_TICK = `${HASHED}cron:`;

/** What every cron tick run's id of a function with a trigger starts with, and no triggered run's does. */
export function cronTickRunPrefix(functionId: string): string {
  return `${functionId}:${CRON_TICK}`;
}

/**
 * A run's workflow id, which is also its lane job id: `<fn>:#cron:<scheduled
 * time>` for a cron tick, the idempotency key for the declared trigger, the
 * event id otherwise. A function id of at most 64 characters keeps a tick's
 * id short of the hashing length.
 */
export function runId(fn: RegisteredFunction, event: FlowEvent): string {
  if (event.name === "flow/cron.tick")
    return `${cronTickRunPrefix(fn.id)}${event.data.scheduledTime}`;
  const key =
    fn.idempotency !== null && event.name === fn.trigger ? fn.idempotency(event) : event.id;
  return flowWorkflowId(fn.id, key);
}

function laneId(fn: RegisteredFunction, event: FlowEvent): string {
  if (fn.lane === null) throw new Error(`${fn.id} has no lane`);
  const prefix = `lane:${fn.lane.scope}`;
  return fn.lane.key ? flowWorkflowId(prefix, fn.lane.key(event)) : prefix;
}

function windowId(fn: RegisteredFunction, key: string): string {
  return flowWorkflowId(`debounce:${fn.id}`, key);
}

/** Every event as {@link parse} returns it, or the first one's contract error. */
async function parseAll(
  events: ReadonlyArray<CandidateEvent>,
): Promise<Result<FlowEvent[], DispatchError>> {
  const parsed: FlowEvent[] = [];
  for (const event of events) {
    const result = await parse(event);
    if (result.isErr()) return err(result.error);
    parsed.push(result.value);
  }
  return ok(parsed);
}

async function ignoring(
  expected: typeof WorkflowNotFoundError | typeof WorkflowExecutionAlreadyStartedError,
  call: () => Promise<unknown>,
): Promise<void> {
  try {
    await call();
  } catch (error) {
    if (!(error instanceof expected)) throw error;
  }
}

/**
 * The event as workflow history may hold it: its name, its id and the data its
 * schema declares. A field the schema doesn't declare stays out of every lane
 * signal, window and run argument.
 */
async function parse(event: CandidateEvent): Promise<Result<FlowEvent, DispatchError>> {
  const { name, id } = event;
  if (typeof id !== "string" || id === "") return err({ kind: "missing_id", event: name });
  const data = await parseEventData(name, event.data);
  return (
    data
      // The schema looked up by `name` returned the data, a pairing the lookup's type can't express.
      .map((declared) => ({ name, id, data: declared }) as FlowEvent)
      .mapErr((issues): DispatchError => ({ kind: "invalid_event", event: name, issues }))
  );
}

export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  const { client, taskQueue, registry, caps } = deps;

  async function cancel(fn: RegisteredFunction, event: FlowEvent): Promise<void> {
    if (fn.cancelOn === null) return;
    const key = fn.cancelOn.key(event);
    if (fn.debounce === null) {
      await ignoring(WorkflowNotFoundError, () =>
        client.getHandle(flowWorkflowId(fn.id, key)).cancel(),
      );
      return;
    }
    const order = fn.cancelOn.order;
    if (order === null) throw new Error(`${fn.id}'s timer cancel has no order`);
    await ignoring(WorkflowNotFoundError, () =>
      client.getHandle(windowId(fn, key)).signal(cancelSignal, { order: order(event) }),
    );
  }

  /** Signal the key's open workflow, or start one, whatever way the last one closed, and signal it. */
  async function wake(fn: RegisteredFunction, key: string): Promise<void> {
    await client.signalWithStart<(key: string) => Promise<void>, []>(fn.workflowType, {
      workflowId: flowWorkflowId(fn.id, key),
      taskQueue,
      args: [key],
      signal: wakeSignal,
      workflowIdReusePolicy: "ALLOW_DUPLICATE",
    });
  }

  async function run(fn: RegisteredFunction, event: FlowEvent, jobId: string): Promise<void> {
    if (fn.entity !== null) return wake(fn, fn.entity.key(event));
    if (fn.lane !== null) {
      const id = laneId(fn, event);
      await client.signalWithStart<typeof laneWorkflow, [Job]>("laneWorkflow", {
        workflowId: id,
        taskQueue,
        args: [{ laneId: id, limit: fn.lane.limit, caps: caps.lane, carried: [] }],
        signal: enqueueSignal,
        signalArgs: [{ functionId: fn.id, workflowType: fn.workflowType, jobId, event }],
      });
      return;
    }
    await ignoring(WorkflowExecutionAlreadyStartedError, () =>
      client.start(fn.workflowType, {
        workflowId: jobId,
        taskQueue,
        args: [event],
        workflowIdReusePolicy: "REJECT_DUPLICATE",
      }),
    );
  }

  async function trigger(fn: RegisteredFunction, event: FlowEvent): Promise<void> {
    if (fn.where !== null && !fn.where(event)) return;
    if (fn.debounce === null) return run(fn, event, runId(fn, event));
    const order = fn.debounce.order;
    await client.signalWithStart<typeof debounceWindowWorkflow, [WindowArrival]>(
      "debounceWindowWorkflow",
      {
        workflowId: windowId(fn, fn.debounce.key(event)),
        taskQueue,
        args: [
          {
            functionId: fn.id,
            periodMs: fn.debounce.periodMs,
            timeoutMs: fn.debounce.timeoutMs,
            caps: caps.window,
            carried: null,
            ...(order === null && { orderless: true as const }),
          },
        ],
        signal: arriveSignal,
        signalArgs: [{ event, order: order === null ? event.id : order(event) }],
      },
    );
  }

  return {
    concerns: (name) =>
      registry.functions.some((fn) => fn.trigger === name || fn.cancelOn?.event === name),
    check: async (events) => (await parseAll(events)).map(() => undefined),
    async emit(events) {
      const parsed = await parseAll(events);
      if (parsed.isErr()) return err(parsed.error);
      for (const event of parsed.value) {
        for (const fn of registry.functions) {
          if (fn.cancelOn?.event === event.name) await cancel(fn, event);
        }
        for (const fn of registry.functions) {
          if (fn.trigger === event.name) await trigger(fn, event);
        }
      }
      return ok(undefined);
    },
    async startRun(functionId, candidate, runKey) {
      const fn = registry.get(functionId);
      if (fn === undefined) return err({ kind: "unknown_function", functionId });
      const parsed = await parse(candidate);
      if (parsed.isErr()) return err(parsed.error);
      const event = parsed.value;
      await run(fn, event, runKey === undefined ? runId(fn, event) : flowWorkflowId(fn.id, runKey));
      return ok(undefined);
    },
  };
}
