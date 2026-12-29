/**
 * Shared harness for the live evals (design/testing.md → Live Tests). A turn
 * runs through the production prompt (`DefaultPromptSource` with the built-in
 * service guidance and the seeded default profile), the built-in tool
 * definitions and `runTurnLoop`, on the seeded profile's model.
 * Steering rules come from the caller; each user message leads with a turn
 * context carrying the time and a text reply modality, with no recalled
 * memories; the per-turn image, sub-agent, skill and MCP tools are left out.
 *
 * The core-memory tools run their production handlers against an in-memory
 * `EvalCoreMemory`, which the prompt's `# User` section also renders from, so
 * a later turn sees what an earlier one wrote. Every other handler returns a
 * canned result, or the caller's (`toolResult`), to arguments its schema
 * accepts: nothing is persisted and
 * nothing outside the model is called. `editSystemPrompt` rewrites the prompt,
 * and `extras` brings tools of the eval's own, with the `Service` parts they
 * reach.
 *
 * `EVAL_REPEATS` (default 1) runs every case that many times. Summary rates
 * count every sample, and each repeat's own rate follows in brackets; the pure
 * checks and summaries live in `eval-checks.ts`.
 */

import { lookup } from "node:dns/promises";
import { ok } from "neverthrow";
import * as R from "remeda";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { BUILT_IN_SERVICE_GUIDANCE, builtInToolSpecs } from "../agent/built-ins.js";
import { createCoreMemoryNamespace } from "../agent/core-memory/core-memory-namespace.js";
import {
  type CoreMemoryScope,
  IDENTITY_BLOCK_KEY,
  type ScopedCoreMemoryBlock,
} from "../agent/core-memory/scope.js";
import { createDocumentTools } from "../agent/document-tools.js";
import { DefaultPromptSource } from "../agent/prompt.js";
import type { SectionedRule } from "../agent/rule-sections.js";
import type { CoreMemoryBlock, Service } from "../agent/service.js";
import type { Profile } from "../agent/store/index.js";
import { createDefaultTools, reject, ToolRegistry, type ToolSpec } from "../agent/tools.js";
import {
  NO_CORE_MEMORY_UPDATES,
  renderTurnContext,
  withTurnContext,
} from "../agent/turn-context.js";
import { createWebTools } from "../agent/web-tools.js";
import { resolveLimits } from "../llm/models.js";
import type { LlmProvider } from "../llm/provider.js";
import type { ContentBlock, Message, Usage } from "../llm/types.js";
import { sumUsage, ZERO_USAGE } from "../llm/usage.js";
import { logger } from "../logger.js";
import { DEFAULT_BASE_PROMPT } from "../setup/seed.js";
import type { AttachmentStore } from "../transport/attachment-store.js";
import { type EvalFailure, type EvalMetric, summariseRates } from "./eval-checks.js";
import { testTranscript } from "./factories.js";
import { runTurnLoop, type TurnLoopResult } from "./run-turn-loop.js";

export type { EvalFailure, EvalMetric } from "./eval-checks.js";
export { isFailure } from "./eval-checks.js";

// An empty `ANTHROPIC_API_KEY=` line in `.env` counts as unset.
export const LIVE_API_KEY =
  (process.env.LIVE === "1" && process.env.ANTHROPIC_API_KEY) || undefined;

/**
 * The model the evals' documented baselines were measured on
 * (design/memory.md, design/evolution.md), so a run compares like with like.
 * `LIVE_MODEL` measures another, the shipped default included.
 */
export const EVAL_MODEL = process.env.LIVE_MODEL ?? "claude-sonnet-5";

/** Samples per case. An empty `EVAL_REPEATS=` counts as unset. */
export const EVAL_REPEATS = z.coerce
  .number()
  .int()
  .positive()
  .default(1)
  .parse(process.env.EVAL_REPEATS || undefined);

/** Every run once per repeat, case by case, tagged with its 0-based repeat. */
export function withRepeats<T extends object>(
  runs: ReadonlyArray<T>,
): Array<T & { repeat: number }> {
  return runs.flatMap((run) => R.range(0, EVAL_REPEATS).map((repeat) => ({ ...run, repeat })));
}

/** `summariseRates` over `EVAL_REPEATS`: a `completed` row, then each metric's rate per group. */
export function rateTable<O extends { repeat: number }>(
  metrics: ReadonlyArray<EvalMetric<O>>,
  groups: Readonly<Record<string, ReadonlyArray<O | EvalFailure>>>,
): Record<string, Record<string, string>> {
  return summariseRates(metrics, groups, EVAL_REPEATS);
}

const EVAL_TIMEZONE = "Europe/London";

/** The seeded default profile: every tool, the seeded base prompt. */
export const EVAL_PROFILE: Profile = {
  id: "01999a00-0000-7000-8000-000000000001",
  userId: null,
  name: "assistant",
  basePrompt: DEFAULT_BASE_PROMPT,
  model: EVAL_MODEL,
  summarizationModel: null,
  extractionModel: null,
  autoRecall: "heuristic",
  voiceMode: "auto",
  toolSet: ["*"],
  memoryScope: null,
  profileClass: null,
  streamChunkChars: 4000,
  streamEdits: true,
  codingAutoapproveMode: "off",
  private: false,
};

export const CoreMemoryBlocksSchema = z.array(z.object({ key: z.string(), content: z.string() }));

const CoreMemoryUpdateInputSchema = z.object({ key: z.string(), content: z.string() });

const MEMORY_TOOLS: ReadonlySet<string> = new Set([
  "core_memory_update",
  "core_memory_read",
  "memory_retain",
  "memory_recall",
  "memory_reflect",
]);

type CoreMemoryNamespace = Service["coreMemory"];

/** The conversation user every eval turn runs for. */
const EVAL_USER_ID = "01999a00-0000-7000-8000-000000000002";

const EVAL_TX = { __evalTx: true } as never;

/**
 * A user's core memory held in process, behind the production `coreMemory`
 * namespace, so reads and writes resolve their scope as a turn's Service
 * does. The store underneath keeps the rows in
 * memory and orders keys by code unit, which is Postgres `ORDER BY key` under
 * the C collation. A linguistic collation such as `en_US` skips `_` at first
 * level, so keys like `work_hours` and `workflow` can swap; the eval
 * fixtures' keys order the same either way.
 */
export class EvalCoreMemory implements CoreMemoryNamespace {
  #rows = new Map<string, ScopedCoreMemoryBlock>();
  #namespace: CoreMemoryNamespace;

  constructor(scope: CoreMemoryScope, rows: ReadonlyArray<ScopedCoreMemoryBlock>) {
    for (const row of rows) this.#rows.set(EvalCoreMemory.#slot(row), row);
    this.#namespace = createCoreMemoryNamespace(
      {
        runInTx: (callback) => callback(EVAL_TX),
        agentStore: {
          getCoreMemoryBlocks: async (_tx, _userId, profileClass) => this.#read(profileClass),
          upsertCoreMemoryBlock: async (_tx, { profileClass, key, content }) => {
            const row = { profileClass, key, content };
            const slot = EvalCoreMemory.#slot(row);
            const stored = this.#rows.get(slot);
            this.#rows.set(slot, row);
            if (stored === undefined) return "created";
            return stored.content === content ? "unchanged" : "updated";
          },
          deleteCoreMemoryBlock: async (_tx, { profileClass, key }) =>
            this.#rows.delete(EvalCoreMemory.#slot({ profileClass, key })),
        },
      },
      { userId: EVAL_USER_ID, scope },
    );
  }

  /** Blocks an unclassed profile reads and writes: the NULL-class scope. */
  static unclassed(blocks: ReadonlyArray<CoreMemoryBlock>): EvalCoreMemory {
    return new EvalCoreMemory(
      { kind: "unclassed" },
      blocks.map((b) => ({ profileClass: null, ...b })),
    );
  }

  get(): ReturnType<CoreMemoryNamespace["get"]> {
    return this.#namespace.get();
  }

  update(key: string, content: string): ReturnType<CoreMemoryNamespace["update"]> {
    return this.#namespace.update(key, content);
  }

  /** Every stored block, in every scope. */
  rows(): ReadonlyArray<ScopedCoreMemoryBlock> {
    return [...this.#rows.values()];
  }

  /** `getCoreMemoryBlocks`: the NULL-class scope in key order, or a class's view. */
  #read(profileClass: string | null): ReadonlyArray<ScopedCoreMemoryBlock> {
    const inScope = (c: string | null) =>
      R.sortBy(
        this.rows().filter((r) => r.profileClass === c),
        R.prop("key"),
      );
    if (profileClass === null) return inScope(null);
    const isIdentity = (r: ScopedCoreMemoryBlock) => r.key === IDENTITY_BLOCK_KEY;
    const own = inScope(profileClass);
    return [
      ...inScope(null).filter(isIdentity),
      ...own.filter(isIdentity),
      ...own.filter((r) => !isIdentity(r)),
    ];
  }

  static #slot(row: Pick<ScopedCoreMemoryBlock, "profileClass" | "key">): string {
    return JSON.stringify([row.profileClass, row.key]);
  }
}

/** What an eval adds to the harness's turn. */
export interface EvalExtras {
  /** Registered as given, in place of the harness's tool of the same name or after its last. */
  tools: ReadonlyArray<ToolSpec>;
  /** What their handlers reach; the harness's own `Service` has none of it. */
  service: Pick<Service, "coding" | "skills">;
}

/**
 * The production tool definitions, with `extra` over them. Any other handler
 * than core memory's and `extra`'s refuses the arguments production refuses,
 * then returns the case's result or a canned one.
 */
export function evalTools(
  toolResult: EvalOverrides["toolResult"],
  extra: ReadonlyArray<ToolSpec>,
): ToolRegistry {
  const production = createDefaultTools(
    builtInToolSpecs({
      webTools: createWebTools(undefined, undefined, (hostname) => lookup(hostname, { all: true })),
      documentTools: createDocumentTools(mock<AttachmentStore>()),
    }),
    EVAL_TIMEZONE,
  );
  const tools = new ToolRegistry();
  const builtIn = production.snapshot();
  for (const spec of builtIn) {
    const replacement = extra.find((e) => e.name === spec.name);
    if (replacement !== undefined) {
      tools.register(replacement);
      continue;
    }
    tools.register(
      spec.name.startsWith("core_memory_")
        ? spec
        : {
            ...spec,
            handler: async (input) => {
              try {
                spec.normalizeInput?.(input);
              } catch (e) {
                if (e instanceof z.ZodError) return reject(e.message);
                throw e;
              }
              return ok(toolResult?.(spec.name, input) ?? cannedResult(spec.name));
            },
          },
    );
  }
  for (const spec of extra) {
    if (!builtIn.some((b) => b.name === spec.name)) tools.register(spec);
  }
  return tools;
}

function cannedResult(tool: string): string {
  switch (tool) {
    case "memory_retain":
      return "Remembered.";
    case "memory_recall":
    case "memory_reflect":
      return "No relevant memories found.";
    default:
      return "Unavailable in this environment.";
  }
}

export interface EvalTurn {
  systemPrompt: string;
  /** The user message as sent: led by its turn context, as production sends it. */
  userMessage: Message;
  result: TurnLoopResult;
}

/** What a case changes in the harness's production setup. */
interface EvalOverrides {
  /** A call's result in place of the canned one, or undefined to keep that. */
  toolResult?: (tool: string, input: unknown) => string | undefined;
  /** Rewrites the assembled system prompt, for an arm that measures a section by leaving it out. */
  editSystemPrompt?: (prompt: string) => string;
  extras?: EvalExtras;
}

/** One turn: assemble the prompt from the current core memory and `rules`, then run the loop. */
export async function runEvalTurn(
  params: EvalOverrides & {
    provider: LlmProvider;
    coreMemory: EvalCoreMemory;
    rules: ReadonlyArray<SectionedRule>;
    history: ReadonlyArray<Message>;
    message: string;
    cacheKey: string;
  },
): Promise<EvalTurn> {
  const { coreMemory } = params;
  const tools = evalTools(params.toolResult, params.extras?.tools ?? []);
  const assembled = await new DefaultPromptSource({
    serviceGuidance: BUILT_IN_SERVICE_GUIDANCE,
  }).assemble({
    profile: EVAL_PROFILE,
    rules: params.rules,
    coreMemory: await coreMemory.get(),
    toolDefinitions: tools.definitions(),
  });
  const systemPrompt = params.editSystemPrompt?.(assembled) ?? assembled;
  const userMessage = withTurnContext<ContentBlock>(
    { role: "user", content: params.message },
    renderTurnContext({
      handledAt: new Date(),
      timezone: EVAL_TIMEZONE,
      context: {
        recalledMemories: [],
        voiceMode: false,
        channelTypes: [],
        announcedCoreMemoryBlocks: [],
      },
      coreMemoryUpdates: NO_CORE_MEMORY_UPDATES,
    }),
  );

  const result = await runTurnLoop({
    provider: params.provider,
    model: EVAL_MODEL,
    transcript: testTranscript({
      system: systemPrompt,
      tools,
      messages: [...params.history, userMessage],
      log: logger,
    }),
    tools,
    service: {
      memory: mock<Service["memory"]>(),
      files: mock<Service["files"]>(),
      coreMemory,
      ...params.extras?.service,
    },
    maxTokens: resolveLimits(EVAL_MODEL).maxOutputTokens,
    cache: { key: params.cacheKey, retention: "short" },
    turnLogger: logger,
  });
  return { systemPrompt, userMessage, result };
}

export interface EvalConversation {
  /** Every message in order, as the conversation would persist it. */
  history: Message[];
  turns: EvalTurn[];
  /** Core memory after each turn. */
  blocksAfter: Array<ReadonlyArray<CoreMemoryBlock>>;
}

/** Scripted user messages, one turn each; every turn sees the history and core memory so far. */
export async function runEvalConversation(
  params: EvalOverrides & {
    provider: LlmProvider;
    coreMemory: EvalCoreMemory;
    rules: ReadonlyArray<SectionedRule>;
    messages: ReadonlyArray<string>;
    cacheKey: string;
  },
): Promise<EvalConversation> {
  const history: Message[] = [];
  const turns: EvalTurn[] = [];
  const blocksAfter: Array<ReadonlyArray<CoreMemoryBlock>> = [];
  for (const message of params.messages) {
    const turn = await runEvalTurn({ ...params, history, message });
    history.push(turn.userMessage, ...turn.result.newMessages);
    turns.push(turn);
    blocksAfter.push((await params.coreMemory.get()).blocks);
  }
  return { history, turns, blocksAfter };
}

/** Every assistant text block of the turn, in order: what the user was shown. */
export function shownText(result: TurnLoopResult): string {
  return result.newMessages
    .filter((m) => m.role === "assistant")
    .flatMap((m) =>
      typeof m.content === "string"
        ? [m.content]
        : m.content.filter((b) => b.type === "text").map((b) => b.text),
    )
    .filter((text) => text.trim() !== "")
    .join("\n\n");
}

/** Memory tool calls per assistant message, in iteration order. */
export function memoryCallsByIteration(
  messages: ReadonlyArray<Message>,
): Array<Array<{ name: string; input: unknown }>> {
  return messages
    .filter((m) => m.role === "assistant")
    .map((m) =>
      typeof m.content === "string"
        ? []
        : m.content.flatMap((b) =>
            b.type === "tool_use" && MEMORY_TOOLS.has(b.name)
              ? [{ name: b.name, input: b.input }]
              : [],
          ),
    );
}

/** The `core_memory_update` calls in `messages`, in call order. */
export function coreMemoryWrites(messages: ReadonlyArray<Message>): CoreMemoryBlock[] {
  return memoryCallsByIteration(messages)
    .flat()
    .flatMap((c) => {
      if (c.name !== "core_memory_update") return [];
      const parsed = CoreMemoryUpdateInputSchema.safeParse(c.input);
      return parsed.success ? [parsed.data] : [{ key: "(unparsed)", content: "" }];
    });
}

/** Token usage summed across an eval run. */
export interface UsageMeter {
  add(usage: Usage): void;
  /** `provider`, with the usage of every `chat` call added to this meter. */
  metered(provider: LlmProvider): LlmProvider;
  /** Input includes the cache reads and writes. */
  summary(): string;
}

export function createUsageMeter(): UsageMeter {
  let total: Readonly<Usage> = ZERO_USAGE;
  const meter: UsageMeter = {
    add: (usage) => {
      total = sumUsage(total, usage);
    },
    metered: (provider) => ({
      name: provider.name,
      chat: async (params, options) => {
        const response = await provider.chat(params, options);
        meter.add(response.usage);
        return response;
      },
      chatStream: (params, options) => provider.chatStream(params, options),
      countTokens: (params) => provider.countTokens(params),
      attachmentLimits: (contextWindow) => provider.attachmentLimits(contextWindow),
    }),
    summary: () =>
      `input ${total.inputTokens} (cache read ${total.cacheReadTokens ?? 0}, ` +
      `cache write ${total.cacheCreationTokens ?? 0}), output ${total.outputTokens}`,
  };
  return meter;
}

export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
