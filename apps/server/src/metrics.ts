import type { Counter, Histogram, MetricAttributes } from "@opentelemetry/api";
import { metrics } from "@opentelemetry/api";

// Lazy instrument access — `metrics.getMeter()` returns a no-op meter when
// no MeterProvider is registered, and the resulting instruments stay no-op
// forever (the API has no proxy meter that re-binds). In production the SDK
// is initialized via `--import ./otel.js` before any module loads, so the
// first instrument access already sees the real meter. In tests, the harness
// registers a provider in beforeEach, after `metrics.ts` has been imported —
// so we resolve instruments on first use, not at module load. Tests can clear
// the cache via `__resetMetricsForTests()` between runs.

interface Instruments {
  llmTokens: Counter;
  debounceWaitMs: Histogram;
  agentIterations: Histogram;
  memoryRecallFailures: Counter;
  coreMemoryEdits: Counter;
  attachmentPlaceholders: Counter;
  promptServerMismatches: Counter;
  promptPrefixViolations: Counter;
  flowLaneAlarms: Counter;
  replyAnnounceFailures: Counter;
}

let cached: Instruments | null = null;

function instruments(): Instruments {
  if (cached) return cached;
  const meter = metrics.getMeter("cogmo");
  cached = {
    llmTokens: meter.createCounter("cogmo.llm.tokens", {
      description: "LLM tokens consumed",
      unit: "tokens",
    }),
    debounceWaitMs: meter.createHistogram("cogmo.debounce.wait_ms", {
      description: "Debounce wait time before message handling fires",
      unit: "ms",
    }),
    agentIterations: meter.createHistogram("cogmo.agent.iterations", {
      description: "LLM call iterations per agent loop turn",
    }),
    memoryRecallFailures: meter.createCounter("cogmo.memory.recall.failures", {
      description: "Auto-recall calls that failed and left the turn without recalled context",
      unit: "{failure}",
    }),
    coreMemoryEdits: meter.createCounter("cogmo.core_memory.edits", {
      description: "core_memory_update writes that changed a block",
      unit: "{edit}",
    }),
    attachmentPlaceholders: meter.createCounter("cogmo.attachments.placeholders", {
      description: "Attachments sent as a placeholder instead of their content",
      unit: "{attachment}",
    }),
    promptServerMismatches: meter.createCounter("cogmo.prompt.server_mismatches", {
      description: "Input transformations a provider reported on a request",
      unit: "{transformation}",
    }),
    promptPrefixViolations: meter.createCounter("cogmo.prompt.prefix_violations", {
      description: "Requests or histories a transcript head check found changed, unexplained",
      unit: "{violation}",
    }),
    flowLaneAlarms: meter.createCounter("cogmo.flow.lane_alarms", {
      description: "Temporal lanes past their backlog threshold or unable to continue as new",
      unit: "{alarm}",
    }),
    replyAnnounceFailures: meter.createCounter("cogmo.agent.reply_announce_failures", {
      description: "Delivered replies whose response/ready could not be published",
      unit: "{reply}",
    }),
  };
  return cached;
}

/**
 * LLM token consumption — cumulative counter labeled by model, provider, and
 * type (input | output | cache_read | cache_create). Useful for cost
 * accounting; sum and rate queries in the backend.
 */
export const llmTokens = {
  add(value: number, attrs?: MetricAttributes): void {
    instruments().llmTokens.add(value, attrs);
  },
};

/**
 * Time inbound messages spent in the debounce window before firing
 * inbound/ready. Histogram so backends can derive p50/p95/max.
 */
export const debounceWaitMs = {
  record(value: number, attrs?: MetricAttributes): void {
    instruments().debounceWaitMs.record(value, attrs);
  },
};

/**
 * Iterations per agent loop turn, sampled once the turn's messages are
 * persisted — see the `persist-new-messages` step in `agent/handle-message/persist-turn.ts` for
 * why that is the only place a durable function can take the sample exactly
 * once. A turn whose persist fails irrecoverably therefore contributes
 * nothing, so read the histogram as "turns that produced a persisted reply",
 * not "turns the loop ran". Spotting runaway loops near the iteration limit
 * (default 20) is the main use case.
 */
export const agentIterations = {
  record(value: number, attrs?: MetricAttributes): void {
    instruments().agentIterations.record(value, attrs);
  },
};

/**
 * Auto-recall failures, labeled by `bank_id`. The turn degrades to a turn
 * context with no recalled memories rather than failing, so a memory outage
 * otherwise shows up only as an agent that seems to have forgotten things.
 *
 * Only the auto-recall path counts, because only it fails silently. The
 * `memory_recall` tool hands its failure to the model as an `is_error`
 * tool_result, which the reply usually relays in the same turn. Incremented
 * inside the `auto-recall` step body, so a re-invocation that replays the
 * cached step adds nothing.
 */
export const memoryRecallFailures = {
  add(value: number, attrs?: MetricAttributes): void {
    instruments().memoryRecallFailures.add(value, attrs);
  },
};

/**
 * `core_memory_update` writes that changed a block, labeled by `key` (a
 * documented key, or `other`), `target` (the scope the write targets:
 * `shared` | `unclassed` | `class` | `override`) and `change` (`created` |
 * `updated` | `deleted`). Counted after the write commits, at most once.
 * Which edits are announced: design/prompt-caching.md → System Prompt
 * Snapshot → An epoch opens.
 */
export const coreMemoryEdits = {
  add(value: number, attrs?: MetricAttributes): void {
    instruments().coreMemoryEdits.add(value, attrs);
  },
};

/**
 * Attachments sent as a placeholder, labeled by `reason`. `unreadable` is an
 * object the renderer can never read (its key gone, its bytes undecryptable),
 * counted the first time a process meets it, since every request that shows
 * the row renders it again. Design: design/transport/attachments.md →
 * Placeholders.
 */
export const attachmentPlaceholders = {
  add(value: number, attrs?: MetricAttributes): void {
    instruments().attachmentPlaceholders.add(value, attrs);
  },
};

/**
 * Input transformations the provider reported on a request (Anthropic's
 * `input_transformations`), labeled by `type`, `reason` and `site`:
 * `iteration` for a chat turn's request, `stage` for a pipeline stage's, its
 * summarization included, and `fork` for a chat turn's summarization and
 * degraded-reply synthesis and `/compact`. Counted inside the step body that
 * sends the request, so a replay adds nothing; `/compact`, outside Inngest,
 * counts as it sends. Which ones mark the transcript head `diverged`:
 * design/prompt-caching.md → Head check.
 */
export const promptServerMismatches = {
  add(value: number, attrs?: MetricAttributes): void {
    instruments().promptServerMismatches.add(value, attrs);
  },
};

/**
 * Unexplained prefix violations, labeled by `site`: `turn` when a turn's
 * history no longer has the transcript head its latest assistant row stored,
 * counted by `open-system-prompt-epoch`; `iteration` or `stage` when a replay
 * rebuilt a request other than the one its `llm-iter<N>` memo recorded,
 * counted by the persist step. Each step counts once, whatever its replays.
 * Design: design/prompt-caching.md → Head check.
 */
export const promptPrefixViolations = {
  add(value: number, attrs?: MetricAttributes): void {
    instruments().promptPrefixViolations.add(value, attrs);
  },
};

/**
 * Lane alarms, labeled by `kind`: `backlog` when a lane holds 1,000 queued
 * jobs, `continue_as_new_skipped` when its queue is too large to carry.
 * Design: design/orchestration-temporal.md → Lane.
 */
export const flowLaneAlarms = {
  add(value: number, attrs?: MetricAttributes): void {
    instruments().flowLaneAlarms.add(value, attrs);
  },
};

/**
 * Delivered replies whose `response/ready` the `announceReply` activity could
 * not confirm published (`agent/handle-message/announce-reply.ts`). `reason` is
 * `refused` (the publisher rejected the event on its contract: a bug, and the
 * reply arms no idle timer) or `unreachable` (no send succeeded within the
 * retry budget, so the reply may arm none). Incremented once per attempt that
 * gives up, so an attempt re-run after a lost result counts again.
 */
export const replyAnnounceFailures = {
  add(value: number, attrs?: MetricAttributes): void {
    instruments().replyAnnounceFailures.add(value, attrs);
  },
};

/** Test-only: drop the cached instruments so the next access re-resolves. */
export function __resetMetricsForTests(): void {
  cached = null;
}
