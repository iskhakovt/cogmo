import { ok } from "neverthrow";
import { z } from "zod";
import { defineTool } from "./tools.js";

const tagsMatchSchema = z.enum(["any", "all", "any_strict", "all_strict"]);
const reflectBudgetSchema = z.enum(["low", "mid", "high"]);

export const memoryRecall = defineTool({
  name: "memory_recall",
  description:
    "Search long-term memory for facts, preferences, or context from past conversations. " +
    "Use at the start of conversations and when context would help. " +
    "Prefer this over asking the user something you might already know.",
  // Durable: Hindsight recall embeds the query (a billable embedding
  // round-trip) and runs a vector search. Inngest re-invokes the whole
  // function at every step boundary, so a non-durable handler re-executes —
  // and re-bills — once per boundary after it; caching also pins the
  // persisted tool_result to the exact text the model saw.
  durable: true,
  // Retry safe: a read, billed.
  retry: "safe",
  parallelSafe: true,
  sideEffectful: false,
  // Repeated recall on one turn usually means the model isn't finding what it
  // wants — nudge to switch tactics earlier than the default.
  invocationBudget: 3,
  schema: z.object({
    query: z.string().describe("Semantic search query — describe what you're looking for"),
  }),
  handler: async (input, service, ctx) => {
    const result = await service.memory.recall(
      input.query,
      ctx !== undefined ? { signal: ctx.signal } : {},
    );
    if (result.memories.length === 0) {
      return ok("No relevant memories found.");
    }
    return ok(result.memories.map((m) => `[${m.type}] ${m.content}`).join("\n"));
  },
});

export const memoryRetain = defineTool({
  name: "memory_retain",
  description:
    "Store a fact in long-term memory, searchable in later conversations: events, details " +
    "(including a family member's), one-off decisions, commitments, facts about other " +
    "people, what used to be true. Who the user is (including who their close family are), " +
    "their active projects and standing preferences and constraints go to core memory " +
    "(core_memory_update) instead. Don't store trivial chat or information already saved in " +
    "files.",
  // Durable: stageRetain INSERTs a pending_memories row. Non-durable it
  // re-inserts on every step boundary after the call — the Observer's
  // downstream dedup absorbs the duplicates, but each one costs an LLM
  // classification pass in the drain.
  durable: true,
  // Retry in_settle: its only effect is the `pending_memories` row, written in the settle transaction.
  retry: "in_settle",
  schema: z.object({
    content: z.string().describe("The fact or information to remember"),
    context: z.string().optional().describe("Optional context about when/why this was learned"),
  }),
  handler: async (input, service) => {
    if (input.context !== undefined) {
      await service.memory.stageRetain(input.content, { context: input.context });
    } else {
      await service.memory.stageRetain(input.content);
    }
    return ok("Remembered.");
  },
});

export const memoryReflect = defineTool({
  name: "memory_reflect",
  // Durable: reflect drives Hindsight's own agentic reasoning loop — multiple
  // billable LLM round-trips per call. On Inngest retry the cached synthesized
  // answer replays, avoiding re-running the whole loop.
  durable: true,
  // Retry safe: a read, billed.
  retry: "safe",
  parallelSafe: true,
  // Read-only synthesis: no writes to memory or anywhere else. Marked false
  // so Class D's progress gate (identical fingerprint + sideEffectful: false)
  // catches identical-args loops — the exact failure mode we want to surface
  // for an expensive billable tool.
  sideEffectful: false,
  description:
    "Synthesize an answer from long-term memory via an agentic reasoning loop — " +
    "searches memories, follows entity-graph links, and returns a synthesized answer " +
    "(not raw hits). Use for open-ended questions that need multi-hop reasoning " +
    'across many facts (e.g. "summarize what I know about Alice", ' +
    '"what risks should I watch for on project X?"). ' +
    "Heavier than `memory_recall`: runs its own LLM calls, higher latency and cost. " +
    "Prefer `memory_recall` for simple lookups; reach for `memory_reflect` only when " +
    "synthesis across many memories is genuinely needed.",
  schema: z.object({
    query: z.string().describe("The question to answer via synthesis over memories"),
    budget: reflectBudgetSchema
      .default("low")
      .describe(
        "Reasoning budget — 'low' (fast, cheap, default), 'mid', or 'high' " +
          "(deeper multi-hop reasoning at higher cost and latency).",
      ),
    tags: z
      .array(z.string())
      .optional()
      .describe("Optional tag filter to narrow which memories are considered."),
    tagsMatch: tagsMatchSchema
      .optional()
      .describe(
        "How to match tags: 'any' (OR, includes untagged), 'all' (AND, includes untagged), " +
          "'any_strict' (OR, excludes untagged), 'all_strict' (AND, excludes untagged).",
      ),
  }),
  handler: async (input, service, ctx) => {
    const result = await service.memory.reflect(input.query, {
      budget: input.budget,
      ...(ctx !== undefined && { signal: ctx.signal }),
      ...(input.tags !== undefined && { tags: input.tags }),
      ...(input.tagsMatch !== undefined && { tagsMatch: input.tagsMatch }),
    });
    return ok(result.answer);
  },
});

export const memoryTools = [memoryRecall, memoryRetain, memoryReflect];
