/**
 * The declarative surface (design/orchestration-temporal.md → Surface): a
 * function is a trigger or a cron, a workflow type, and flow control. A
 * config the flow layer can't honour is rejected at boot.
 */

import type { EventName, FlowEvent, FlowEventOf } from "./types.js";

type DataOf<N extends EventName> = FlowEventOf<N>["data"];
type Keyed = (event: FlowEvent) => string;

/** A triggering event as an `idempotency` key function receives it. */
export interface TriggerEvent<N extends EventName> {
  name: N;
  id: string;
  data: DataOf<N>;
}

export interface FunctionConfig<N extends EventName, C extends EventName> {
  id: string;
  /** The handler workflow. It takes the triggering event, `CronArgs` for a `cron` alone, or the key for an `entity`. */
  workflowType: string;
  trigger?: N;
  /**
   * Which triggering events start a run: a `false` starts and enqueues
   * nothing, so no other event's data reaches the function's history.
   */
  where?: (data: DataOf<N>) => boolean;
  /** At most `limit` runs per key at once, in arrival order. Functions naming one `scope` share its lanes. */
  concurrency?: { scope?: string; key?: (data: DataOf<N>) => string; limit: number };
  /**
   * One run per burst on a key. With `order`, the burst's newest event by it
   * names the run, and an event at or below the newest seen is dropped. With
   * none, the last arrival wins and every fire is a run of its own, named by
   * the window (design/orchestration-temporal.md → Debounce window).
   */
  debounce?: {
    key: (data: DataOf<N>) => string;
    order?: (data: DataOf<N>) => string;
    periodMs: number;
    timeoutMs: number | null;
  };
  /**
   * `event` cancels the run or window that `key` names. With `idempotency`, a
   * one-shot waiter; with `debounce`, a restartable timer ordered by `order`.
   */
  cancelOn?: { event: C; key: (data: DataOf<C>) => string; order?: (data: DataOf<C>) => string };
  /** One run per key, for as long as the namespace retains the closed run. */
  idempotency?: (event: TriggerEvent<N>) => string;
  /**
   * One workflow per key, which outlives its trigger: each event wakes the
   * open one or starts one. The workflow takes the key, a row's id, and none
   * of the event (design/orchestration-temporal.md → Entity workflow).
   */
  entity?: { key: (data: DataOf<N>) => string };
  cron?: { schedule: string; paused: boolean };
}

export interface RegisteredFunction {
  id: string;
  workflowType: string;
  trigger: EventName | null;
  where: ((event: FlowEvent) => boolean) | null;
  lane: { scope: string; limit: number; key: Keyed | null } | null;
  debounce: { key: Keyed; order: Keyed | null; periodMs: number; timeoutMs: number | null } | null;
  cancelOn: { event: EventName; key: Keyed; order: Keyed | null } | null;
  idempotency: Keyed | null;
  entity: { key: Keyed } | null;
  cron: { schedule: string; paused: boolean } | null;
}

/** An event's data, typed by its name. The dispatcher routes by name, so a mismatch is a bug. */
function dataOf<N extends EventName>(event: FlowEvent, name: N): DataOf<N> {
  if (event.name !== name) throw new Error(`expected a ${name} event, got ${event.name}`);
  // The name check makes `event` a `FlowEventOf<N>`, and the dispatcher has
  // validated its data against that event's schema; the compiler can't carry
  // a name comparison through to the data of a generic `Extract`.
  return event.data as DataOf<N>;
}

/** Prefixes of the flow layer's own workflow ids, which a run id `<function id>:…` must not share. */
const RESERVED_IDS = new Set(["lane", "debounce", "cron"]);

/** Bounds every run id the function's prefix starts, a cron tick's among them. */
const MAX_ID_LENGTH = 64;

function configErrors<N extends EventName, C extends EventName>(
  config: FunctionConfig<N, C>,
): string[] {
  const { trigger, concurrency, debounce, cancelOn, idempotency, entity, cron } = config;
  const rules: Array<[boolean, string]> = [
    [config.id === "" || config.id.includes(":"), "id must be non-empty and free of ':'"],
    [config.id.length > MAX_ID_LENGTH, `id must be at most ${MAX_ID_LENGTH} characters`],
    [
      RESERVED_IDS.has(config.id),
      "id is reserved: the flow layer's own workflow ids start with it",
    ],
    [trigger === undefined && cron === undefined, "needs a trigger or a cron"],
    [
      trigger === undefined &&
        cron !== undefined &&
        [concurrency, debounce, cancelOn, idempotency, config.where].some((c) => c !== undefined),
      "a cron alone takes no flow control: its Schedule's overlap policy is the single flight",
    ],
    [
      trigger !== undefined &&
        cron !== undefined &&
        (concurrency === undefined || concurrency.key !== undefined),
      "a cron with a trigger needs one unkeyed lane, which both paths enqueue on",
    ],
    [
      trigger !== undefined &&
        cron !== undefined &&
        (debounce !== undefined || cancelOn !== undefined),
      "a cron with a trigger takes no debounce or cancelOn",
    ],
    [
      cancelOn !== undefined && concurrency !== undefined,
      "cancelOn with concurrency: a cancel can't reach a job queued in a lane",
    ],
    [
      cancelOn !== undefined && (debounce === undefined) === (idempotency === undefined),
      "cancelOn needs exactly one of idempotency (a waiter) or debounce (a timer)",
    ],
    [
      cancelOn !== undefined && debounce !== undefined && cancelOn.order === undefined,
      "a timer's cancelOn needs an order",
    ],
    [
      cancelOn !== undefined && debounce !== undefined && debounce.order === undefined,
      "an orderless window takes no cancelOn: a cancel is ordered against the window's newest event",
    ],
    [
      debounce !== undefined && idempotency !== undefined,
      "a debounced run's id derives from its newest event, so it takes no idempotency",
    ],
    [
      entity !== undefined &&
        [concurrency, debounce, cancelOn, idempotency, cron].some((c) => c !== undefined),
      "an entity takes no concurrency, debounce, cancelOn, idempotency or cron: its key names its one workflow",
    ],
    [
      concurrency !== undefined && (!Number.isInteger(concurrency.limit) || concurrency.limit < 1),
      "concurrency.limit must be a positive integer",
    ],
    [concurrency?.scope?.includes(":") === true, "concurrency.scope must be free of ':'"],
    [debounce !== undefined && !(debounce.periodMs > 0), "debounce.periodMs must be positive"],
    [
      debounce?.timeoutMs !== undefined &&
        debounce.timeoutMs !== null &&
        debounce.timeoutMs < debounce.periodMs,
      "debounce.timeoutMs must be null or at least periodMs",
    ],
  ];
  return rules.filter(([violated]) => violated).map(([, message]) => message);
}

/** Validate a function's config and erase its event types. Throws on a config the flow layer can't honour. */
export function defineFunction<N extends EventName, C extends EventName>(
  config: FunctionConfig<N, C>,
): RegisteredFunction {
  const errors = configErrors(config);
  if (errors.length > 0) throw new Error(`function ${config.id}: ${errors.join("; ")}`);
  const { trigger, where, concurrency, debounce, cancelOn, idempotency, entity } = config;
  const triggered = (event: FlowEvent): TriggerEvent<N> => {
    if (trigger === undefined) throw new Error(`${config.id} has no trigger`);
    return { name: trigger, id: event.id, data: dataOf(event, trigger) };
  };
  const laneKey = concurrency?.key;
  const cancelOrder = cancelOn?.order;
  const debounceOrder = debounce?.order;
  return {
    id: config.id,
    workflowType: config.workflowType,
    trigger: trigger ?? null,
    where: where ? (event) => where(triggered(event).data) : null,
    lane: concurrency
      ? {
          scope: concurrency.scope ?? config.id,
          limit: concurrency.limit,
          key: laneKey ? (event) => laneKey(triggered(event).data) : null,
        }
      : null,
    debounce: debounce
      ? {
          key: (event) => debounce.key(triggered(event).data),
          order: debounceOrder ? (event) => debounceOrder(triggered(event).data) : null,
          periodMs: debounce.periodMs,
          timeoutMs: debounce.timeoutMs,
        }
      : null,
    cancelOn: cancelOn
      ? {
          event: cancelOn.event,
          key: (event) => cancelOn.key(dataOf(event, cancelOn.event)),
          order: cancelOrder ? (event) => cancelOrder(dataOf(event, cancelOn.event)) : null,
        }
      : null,
    idempotency: idempotency ? (event) => idempotency(triggered(event)) : null,
    entity: entity ? { key: (event) => entity.key(triggered(event).data) } : null,
    cron: config.cron ?? null,
  };
}

export interface FunctionRegistry {
  readonly functions: ReadonlyArray<RegisteredFunction>;
  get(id: string): RegisteredFunction | undefined;
}

/** Check the functions against each other: unique ids, and one limit per shared lane scope. Throws at boot. */
export function createRegistry(functions: ReadonlyArray<RegisteredFunction>): FunctionRegistry {
  const byId = new Map(functions.map((fn) => [fn.id, fn]));
  if (byId.size !== functions.length) throw new Error("function ids must be unique");
  const limits = new Map<string, number>();
  for (const fn of functions) {
    if (fn.lane === null) continue;
    const declared = limits.get(fn.lane.scope);
    if (declared !== undefined && declared !== fn.lane.limit) {
      throw new Error(
        `lane scope ${fn.lane.scope} is declared with limits ${declared} and ${fn.lane.limit}`,
      );
    }
    limits.set(fn.lane.scope, fn.lane.limit);
  }
  return { functions: [...functions], get: (id) => byId.get(id) };
}
