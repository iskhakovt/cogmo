import { type Err, err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { type ZodType, z } from "zod";
import { toObjectJsonSchema } from "../llm/json-schema.js";
import type { JsonSchema, ToolDefinition } from "../llm/types.js";
import { logger } from "../logger.js";
import type { Service } from "./service.js";
import { coerceToolInput } from "./tool-input-coercion.js";
import type { ToolSource } from "./tool-matchers.js";

/**
 * Per-call context for one tool invocation. Distinct from {@link Service},
 * which is the per-conversation capability bundle (and the ACL boundary):
 * this carries facts about *this* call, so it can't be folded in there
 * without making a shared object per-call.
 *
 * Optional on {@link ToolHandler} by design — a handler declared
 * `(input, service)` is assignable to the three-parameter type, so tools
 * that don't need a call context are unaffected.
 */
export interface ToolCallContext {
  /**
   * Deterministic token identifying this tool call, stable across every
   * re-execution of it: the retry that follows a crash between a side effect
   * committing and the call's result being stored.
   * Derived from durable turn state, never from anything the model mints.
   *
   * Side-effectful tools pass it to whatever DB-level idempotency their
   * domain provides (`coding_tasks.idempotency_key`,
   * `skill_runs.idempotency_key`).
   */
  idempotencyKey: string;
  /**
   * Cancels the call. A handler checks it before its effect or passes it to
   * the I/O it waits on; an aborted call's outcome is never recorded.
   */
  signal: AbortSignal;
  /**
   * The `turns` row making the call, a chat turn's or a pipeline stage's. A run
   * `start_pipeline` opens records it as its origin, whose reply the run's
   * first stage waits for.
   */
  turnId: string;
  /**
   * The conversation the turn belongs to: a chat's, a scheduled fire's or a
   * pipeline run's. State a tool keeps between calls is keyed by it, so that no
   * other conversation reaches it.
   */
  conversationId: string;
  /**
   * Which attempt of which call of the turn this is, unique within the turn:
   * a tool that writes an object keys it by attempt.
   */
  attempt: ToolCallAttempt;
}

/** A turn's tool call and the lease its running attempt holds (design/turn-workflow.md → Units). */
export interface ToolCallAttempt {
  iteration: number;
  position: number;
  lease: number;
}

/**
 * An expected tool failure: the call was well-formed enough to reach the
 * handler, but the tool can't do what it asked — bad arguments, an
 * unconfigured capability, an upstream refusal. The loop answers it with an
 * `is_error` tool_result reading `Error: <message>`, so the model can
 * re-decide, and Class D counts the call as no progress.
 */
export interface ToolRejection {
  /** LLM-facing explanation of why the call failed and, ideally, what to try instead. */
  readonly message: string;
}

/** What a handler resolves to: the tool_result content, or a rejection. */
export type ToolOutcome = Result<string, ToolRejection>;

/** Reject a tool call with an LLM-facing message. */
export function reject(message: string): Err<never, ToolRejection> {
  return err({ message });
}

/**
 * A tool handler receives validated input and the scoped service, and
 * resolves to a {@link ToolOutcome}. Expected failures are `err`; a throw
 * means a bug, which the loop still answers with an `is_error` tool_result
 * but logs as one.
 */
export type ToolHandler = (
  input: Record<string, unknown>,
  service: Service,
  ctx?: ToolCallContext,
) => Promise<ToolOutcome>;

/**
 * Full tool specification — execution-environment agnostic.
 * JSON Schema is the universal contract; Zod is a convenience for TypeScript tools.
 */
export interface ToolSpec {
  name: string;
  /** Whose tool it is, set where the turn's sources are composed; absent on Cogmo's own. */
  source?: Exclude<ToolSource, "cogmo">;
  description: string;
  inputSchema: JsonSchema;
  handler: ToolHandler;
  /**
   * How often a turn may run this handler for one call
   * (design/turn-workflow.md → Tools under activities): `safe` where a second
   * run returns or converges on the first's effect (a downstream key, an
   * idempotent write, a read), `in_settle` where the handler's only effect is
   * rows `toolCall` writes in the call's settle transaction, `once` where
   * neither holds. Part of the frozen tool table; a table frozen without it
   * reads as `once`.
   */
  retry: ToolRetry;
  /**
   * Whose turn may call it (design/agents.md → Turn Authority): `user_turn`
   * where a call extends the agent's own work, launches unattended work or
   * writes a standing instruction, `any_turn` otherwise. Read from the live
   * spec, never from the frozen tool table.
   */
  requires: ToolRequires;
  /**
   * Canonicalize raw provider arguments into the value the handler will
   * actually receive. The loop digests THIS into the call's idempotency
   * key, so a re-delivery that phrases the same request differently — a
   * nested object sent as a JSON string, a field the schema drops — still
   * yields one key rather than minting a second side effect.
   *
   * **Must be deterministic.** The key is recomputed from scratch in every
   * attempt that runs the handler, and no in-process cache can
   * survive that — a schema with a dynamic `.default(() => …)` or a
   * `.transform()` reading the clock would mint a different key each time and
   * silently defeat the dedup. {@link defineTool}'s per-invocation memo keeps
   * the key aligned with the value the handler sees *within* one invocation;
   * determinism is what makes it hold *across* them, and `tools.test.ts`
   * asserts it over the whole registry.
   *
   * A hand-built spec that omits this has its raw arguments digested
   * instead, which can only mint a duplicate, never collapse two distinct
   * requests into one.
   */
  normalizeInput?: (raw: Record<string, unknown>) => unknown;
  /**
   * Declares the handler has no ordering dependency on sibling tool calls in
   * the same turn. Consecutive parallelSafe entries in the LLM's tool_use
   * sequence run via `Promise.all`; unsafe entries run individually between
   * those groups, preserving emission order.
   *
   * Safe: read-only HTTP, independent provider calls, pure compute. Unsafe:
   * writes against shared state (core memory blocks, same file path).
   */
  parallelSafe?: boolean;
  /**
   * Declares the handler has no observable side effect on the world — pure
   * read of state the agent doesn't own (file system, web, memory, clock).
   *
   * Consumed by the Class D loop-pathology gate: an iteration whose tool
   * calls are all `sideEffectful: false` does not count as "progress", so
   * repeating the same read-only fingerprint trips the stuck-loop detector
   * (see `design/agent-resilience.md` → Class D).
   *
   * The field is **optional**, and `undefined` is treated as `true` by
   * consumers (`spec.sideEffectful ?? true`) — fail-safe, so a missing flag
   * never causes Class D to falsely trip on a tool that genuinely makes
   * progress. Tools opt in to `false` only when the handler is a pure read.
   */
  sideEffectful?: boolean;
  /**
   * Per-turn cap on how many *iterations* this tool may run in before
   * the Class D volume-cluster trigger intercepts further calls. Must
   * be a positive integer (>= 1); `defineTool` rejects 0 and negative
   * values at registration time.
   *
   * Counted regardless of per-call outcome — volume is the signal, not
   * failure rate. A successful same-tool result dilutes attention the
   * same as a failed one. Default at the consumer is
   * `DEFAULT_INVOCATION_BUDGET`; tools opt in to a different value when
   * the cost / legitimate-use shape diverges from the default
   * (image-gen 2, memory_recall 3, read_file 10, etc.).
   *
   * See `design/agent-resilience.md` → Volume cluster trigger.
   */
  invocationBudget?: number;
}

/** The retry classes of {@link ToolSpec.retry}. */
export const TOOL_RETRY_CLASSES = ["safe", "in_settle", "once"] as const;

export type ToolRetry = (typeof TOOL_RETRY_CLASSES)[number];

/** The turns that may call a tool ({@link ToolSpec.requires}). */
export type ToolRequires = "any_turn" | "user_turn";

/**
 * The tools whose handler calls only `Service` methods `toolCall` can scope
 * to the settle transaction: `memory.stageRetain`. Only these may declare
 * `retry: "in_settle"`.
 */
const IN_SETTLE_TOOLS: ReadonlySet<string> = new Set(["memory_retain"]);

/** Whether a call of this class writes its rows in the settle transaction. */
export function runsInSettle(retry: ToolRetry): boolean {
  return match(retry)
    .with("in_settle", () => true)
    .with("safe", "once", () => false)
    .exhaustive();
}

/**
 * Default per-tool invocation budget when `ToolSpec.invocationBudget` is
 * unset. Conservative fail-safe — see the section in
 * `design/agent-resilience.md` for per-tool calibration.
 */
export const DEFAULT_INVOCATION_BUDGET = 5;

/**
 * Typed helper for defining in-process TypeScript tools.
 *
 * Generates JSON Schema from Zod via z.toJSONSchema(), and wraps
 * the handler with schema.parse() for runtime input validation.
 * Input that fails validation rejects the call with the Zod error's
 * message, so the LLM can retry with corrected input.
 */
export function defineTool<T>(opts: {
  name: string;
  description: string;
  schema: ZodType<T>;
  handler: (input: T, service: Service, ctx?: ToolCallContext) => Promise<ToolOutcome>;
  /** See `ToolSpec.retry`. */
  retry: ToolRetry;
  /** See `ToolSpec.requires`. */
  requires: ToolRequires;
  /** See `ToolSpec.parallelSafe`. */
  parallelSafe?: boolean;
  /** See `ToolSpec.sideEffectful`. */
  sideEffectful?: boolean;
  /** See `ToolSpec.invocationBudget`. */
  invocationBudget?: number;
}): ToolSpec {
  if (
    opts.invocationBudget !== undefined &&
    (!Number.isInteger(opts.invocationBudget) || opts.invocationBudget < 1)
  ) {
    throw new Error(
      `defineTool(${opts.name}): invocationBudget must be a positive integer (>= 1); got ${opts.invocationBudget}`,
    );
  }
  const inputSchema = toObjectJsonSchema(opts.schema);
  // One parse per raw payload, shared by `normalizeInput` (which the loop
  // digests into the call's idempotency key) and the handler wrapper. Parsing
  // twice would let a schema with a non-deterministic `.default(() => ...)`
  // or `.transform()` hand the key a different value than the handler sees —
  // and hand a retry a different key again, which is the dedup gone. Keyed on
  // the raw object's identity, which is stable for the lifetime of one
  // `runOne`; entries fall out with the payload.
  // Boxed so a schema whose output is a primitive (`.transform()` to a
  // string, say) still caches — an unboxed `undefined` miss would re-parse and
  // reopen the double-parse gap this exists to close. Keyed weakly on the raw
  // payload, which `coerceToolInput` accepts as a root-level JSON *string*
  // when a provider double-encodes the arguments; a string is not a legal
  // WeakMap key, so a non-object payload skips the cache rather than throwing.
  const parsed = new WeakMap<object, { value: T }>();
  const parseOnce = (raw: Record<string, unknown>): T => {
    const cacheable = typeof raw === "object" && raw !== null;
    const hit = cacheable ? parsed.get(raw) : undefined;
    if (hit) return hit.value;
    // Some providers occasionally serialize a nested object argument as a
    // JSON string; unwrap once before Zod so the parse error the LLM sees
    // reflects a real schema violation, not a serialization quirk.
    const { value, coercedPaths } = coerceToolInput(raw, inputSchema);
    if (coercedPaths.length > 0) {
      logger.debug({ tool: opts.name, paths: coercedPaths }, "coerced stringified tool input");
    }
    const out = opts.schema.parse(value);
    if (cacheable) parsed.set(raw, { value: out });
    return out;
  };
  return {
    name: opts.name,
    description: opts.description,
    inputSchema,
    handler: async (raw, service, ctx) => {
      let input: T;
      try {
        input = parseOnce(raw);
      } catch (e) {
        if (e instanceof z.ZodError) return reject(e.message);
        throw e;
      }
      return opts.handler(input, service, ctx);
    },
    // The value the handler will receive, exposed so the loop keys a call on
    // its normalized arguments rather than the raw payload.
    normalizeInput: parseOnce,
    retry: opts.retry,
    requires: opts.requires,
    ...(opts.parallelSafe !== undefined && { parallelSafe: opts.parallelSafe }),
    ...(opts.sideEffectful !== undefined && { sideEffectful: opts.sideEffectful }),
    ...(opts.invocationBudget !== undefined && { invocationBudget: opts.invocationBudget }),
  };
}

/**
 * Registry of available tools. Maps tool name → spec.
 * The agentic loop uses this to resolve tool calls from the LLM.
 */
export class ToolRegistry {
  #tools = new Map<string, ToolSpec>();

  /** Throws for an `in_settle` spec outside the tools whose `Service` calls the settle can scope. */
  register(spec: ToolSpec): void {
    if (runsInSettle(spec.retry) && !IN_SETTLE_TOOLS.has(spec.name)) {
      throw new Error(
        `tool ${spec.name} declares retry "in_settle", but its Service calls can't be scoped to the settle transaction`,
      );
    }
    this.#tools.set(spec.name, spec);
  }

  get(name: string): ToolSpec | undefined {
    return this.#tools.get(name);
  }

  definitions(): ToolDefinition[] {
    return [...this.#tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }));
  }

  /**
   * Return all registered specs as an array. Used by callers that need to
   * build a per-turn registry layered on top of this one (e.g. handle-message
   * adds dynamically-registered skill tools each turn).
   */
  snapshot(): readonly ToolSpec[] {
    return [...this.#tools.values()];
  }
}

/**
 * Create a registry with built-in tools.
 *
 * @param defaultTimezone IANA timezone for the current_time tool (e.g. "Europe/Moscow")
 */
export function createDefaultTools(extraTools: ToolSpec[], defaultTimezone: string): ToolRegistry {
  const registry = new ToolRegistry();

  registry.register(
    defineTool({
      name: "get_current_time",
      description:
        "Returns the current date, time, day of week, and timezone. " +
        "Use for scheduling, deadlines, or time questions. Each user message's turn context gives " +
        "the minute it was handled — call this tool for the exact time, later in a long turn, " +
        "or in another timezone.",
      // Retry safe: a read.
      retry: "safe",
      requires: "any_turn",
      parallelSafe: true,
      sideEffectful: false,
      schema: z.object({
        timezone: z
          .string()
          .optional()
          .describe("IANA timezone name (e.g. 'America/New_York'). Defaults to user's timezone."),
      }),
      handler: async (input) => {
        const tz = input.timezone ?? defaultTimezone;
        if (!isTimeZone(tz)) {
          return reject(
            input.timezone === undefined
              ? `the configured default timezone "${tz}" is invalid; pass an explicit IANA timezone such as "Europe/London".`
              : `unknown timezone "${tz}"; pass an IANA name such as "Europe/London".`,
          );
        }
        const now = new Date();
        const formatter = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        });
        const parts = Object.fromEntries(
          formatter.formatToParts(now).map((p) => [p.type, p.value]),
        );
        const offset = getUtcOffset(now, tz);

        return ok(
          JSON.stringify({
            iso: now.toISOString(),
            date: `${parts.weekday}, ${parts.month} ${parts.day}, ${parts.year}`,
            time: `${parts.hour}:${parts.minute}`,
            dayOfWeek: parts.weekday,
            timezone: tz,
            utcOffset: offset,
          }),
        );
      },
    }),
  );

  for (const tool of extraTools) {
    registry.register(tool);
  }

  return registry;
}

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch (e) {
    if (e instanceof RangeError) return false;
    throw e;
  }
}

function getUtcOffset(date: Date, timezone: string): string {
  const offsetStr = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    timeZoneName: "shortOffset",
  })
    .formatToParts(date)
    .find((p) => p.type === "timeZoneName")?.value;
  // shortOffset returns "GMT", "GMT+3", "GMT-5:30", etc.
  return offsetStr?.replace("GMT", "UTC") ?? "UTC";
}
