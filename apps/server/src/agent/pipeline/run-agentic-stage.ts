/**
 * One `agentic` stage of a pipeline run, executed as an agent turn in the
 * run's own conversation.
 *
 * Built from the same primitives `handle-message` composes — `loadTurnHistory`,
 * `composeTurnTools`, `buildTurnService`, `compactMessages`,
 * `runStreamingAgentLoop`, `insertMessages` — under stage policy instead of
 * chat policy: no debounce, batching, cooldown or voice; the stage's prose
 * and earlier artifacts as the user message; the stage allowlist narrowing
 * the profile's tools; a degraded loop failing the stage rather than
 * apologising in chat. Service assembly and the in-turn retry policy are the
 * shared `buildTurnService` / `createTurnStepRunner`.
 *
 * Replay contract: every read the turn depends on and every side effect runs
 * in a step keyed on SDK-local state, so a re-invocation plans the same steps
 * and bills nothing twice. The stage's prompt is persisted as a
 * `source='pipeline'` inbound keyed `pipeline:<runId>:<stageId>:<iteration>`;
 * its id is the messages' cursor and the loop's `turnKey`.
 *
 * The stage's rows stay out of the chat pipeline's cursor: chat reads skip
 * `source='pipeline'` inbounds and the assistant rows cursored on them.
 */

import type { Logger } from "pino";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { EventPublisher } from "../../inngest/durable.js";
import { isRetriableProviderError } from "../../llm/fallback.js";
import { resolveLimits } from "../../llm/models.js";
import {
  type LlmProviderResolver,
  ProviderConfigError,
  type ResolvedLlm,
} from "../../llm/resolver.js";
import type { ContentBlock, CountTokensParams } from "../../llm/types.js";
import type { McpRegistry } from "../../mcp/registry.js";
import type { MemoryProvider } from "../../memory/provider.js";
import type { SkillRunner } from "../../skills/runner.js";
import { buildSkillTools, composeTurnTools } from "../../skills/skill-tool-builder.js";
import { createSkillsService } from "../../skills/skills-service.js";
import { type DeliveryRouter, pushOrThrow } from "../../transport/delivery-router.js";
import type { TransportStore } from "../../transport/store/index.js";
import { loggableError } from "../../util/loggable-error.js";
import { type FixedCutoff, fixAttachmentCutoff } from "../attachments/attachment-cutoff.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import { renderForkSpan } from "../attachments/render-fork-span.js";
import { renderStoredMessages } from "../attachments/render-stored-content.js";
import type { CodingService } from "../coding/service.js";
import {
  compactedView,
  compactMessages,
  extractSummaryText,
  rewroteWithoutSummary,
  shouldSkipCounting,
  summarizationRequest,
} from "../context.js";
import { loadConversationContext } from "../conversation/load-conversation-context.js";
import {
  loadTurnHistory,
  summarizedSpan,
  TurnRowMissingError,
} from "../conversation/load-turn-history.js";
import { storeTurnContext } from "../conversation/store-turn-context.js";
import { loadCoreMemoryScope } from "../core-memory/load-core-memory-scope.js";
import { offeredBuiltIns } from "../core-memory-tools.js";
import type { FileWorkspace } from "../files.js";
import { freezeLimits, limitsPolicy } from "../handle-message/resolve-turn-model.js";
import type { ImageToolsLoader } from "../image-tools-loader.js";
import { reportInTurnViolation } from "../in-turn-violation.js";
import type {
  AgentLoopResult,
  StepRunner,
  StreamingAgentLoopParams,
  StreamingLoopOutcome,
} from "../loop.js";
import type { PromptSource } from "../prompt.js";
import { computeRetraction } from "../retraction.js";
import { createSchedulingService } from "../scheduling/scheduling-service.js";
import { countServerMismatches } from "../server-mismatches.js";
import type { AgentStore } from "../store/index.js";
import { toStoredMessage } from "../stored-content.js";
import { buildSubAgentTools } from "../subagent/sub-agent-tool-builder.js";
import { historyStart, stripThinkingBefore } from "../system-prompt-snapshot.js";
import type { ToolRegistry } from "../tools.js";
import { openTranscript } from "../transcript.js";
import { type HeadView, type PrefixViolationPolicy, rowHeads } from "../transcript-head.js";
import { turnCacheIntent } from "../turn-cache-intent.js";
import {
  findTurnContext,
  NO_CORE_MEMORY_UPDATES,
  renderTurnContext,
  replaceTurnContext,
  withTurnContext,
} from "../turn-context.js";
import { buildTurnService } from "../turn-service.js";
import { asNonRetriable } from "../turn-step-runner.js";
import { bindFrozenTools, freezeToolTable } from "../turn-tools.js";
import { extractStageArtifact } from "./extract-artifact.js";
import type { PipelineRunFailure } from "./run-failure.js";
import type { StageArtifact, StageOutputs } from "./run-types.js";
import { buildStagePrompt } from "./stage-prompt.js";
import { restrictToStage } from "./stage-tools.js";
import type { PipelineDefinition, Stage } from "./types.js";

export interface AgenticStageDeps {
  runInTx: Transactor;
  /** What the stage's skills service emits through. */
  publisher: EventPublisher;
  agentStore: AgentStore;
  transportStore: TransportStore;
  resolveProvider: LlmProviderResolver;
  tools: ToolRegistry;
  imageToolsLoader?: ImageToolsLoader;
  memory: MemoryProvider;
  promptSource: PromptSource;
  fileWorkspace: FileWorkspace;
  /** Renders stored attachment refs, through the process's memo. */
  attachmentReader: AttachmentReader;
  deliveryRouter: DeliveryRouter;
  runStreamingAgentLoop: (params: StreamingAgentLoopParams) => Promise<StreamingLoopOutcome>;
  codingServiceFactory?: (conversationId: string) => CodingService;
  skillRunner?: SkillRunner;
  mcpRegistry?: McpRegistry;
  userTimezone: string;
  /**
   * What the in-turn head check does on an unexplained divergence
   * (design/prompt-caching.md → Head check). A stage skips the across-turn
   * check: it sends its own system prompt and tools.
   */
  prefixViolation: PrefixViolationPolicy;
}

export interface AgenticStageArgs {
  runId: string;
  stageId: string;
  iteration: number;
  conversationId: string;
  definition: PipelineDefinition;
  stage: Stage;
  stageOutputs: StageOutputs;
  /** The Inngest run executing this stage — the delivery handle's run id. */
  inngestRunId: string;
}

/**
 * `run` is a plain durable step; `stepRun` additionally applies the in-turn
 * retry policy (no step retries for tool handlers, fail-fast on deterministic
 * provider errors) that the agent loop's own steps expect.
 */
export interface AgenticStageSteps {
  run: StepRunner;
  stepRun: StepRunner;
}

export type AgenticStageOutcome =
  | { kind: "completed"; artifact: StageArtifact | null }
  | { kind: "failed"; failure: PipelineRunFailure };

export function stageInboundKey(runId: string, stageId: string, iteration: number): string {
  return `pipeline:${runId}:${stageId}:${iteration}`;
}

async function resolveOrFail(
  resolveProvider: LlmProviderResolver,
  model: string,
): Promise<ResolvedLlm> {
  try {
    return await resolveProvider(model);
  } catch (err) {
    if (err instanceof ProviderConfigError) throw asNonRetriable(err);
    throw err;
  }
}

export async function runAgenticStage(
  deps: AgenticStageDeps,
  args: AgenticStageArgs,
  steps: AgenticStageSteps,
  log: Logger,
): Promise<AgenticStageOutcome> {
  const { runId, stageId, iteration, conversationId, definition, stage, stageOutputs } = args;
  const prompt = buildStagePrompt({ definition, stage, stageOutputs });

  const ctx = await steps.run("load-stage-context", () =>
    deps.runInTx(async (tx) => {
      const conv = await deps.agentStore.getConversation(tx, conversationId);
      if (!conv) throw new Error(`Conversation not found: ${conversationId}`);
      const profile = await deps.agentStore.getProfile(tx, conv.profileId);
      if (!profile) throw new Error(`Profile not found: ${conv.profileId}`);
      return {
        userId: conv.userId,
        profileId: conv.profileId,
        isPrivate: conv.isPrivate,
        model: profile.model,
        summarizationModel: profile.summarizationModel ?? profile.model,
      };
    }),
  );

  // The prompt row and its user message commit together, so a retry that
  // finds the inbound already there also finds the message.
  const { inboundId } = await steps.run("persist-stage-prompt", () =>
    deps.runInTx(async (tx) => {
      const key = stageInboundKey(runId, stageId, iteration);
      const existing = await deps.transportStore.findInboundByIdempotencyKey(tx, key);
      if (existing) return { inboundId: existing.id };
      const inbound = await deps.transportStore.persistInbound(tx, {
        source: "pipeline",
        idempotencyKey: key,
        conversationId,
        content: prompt,
        platformTs: new Date(),
      });
      await deps.agentStore.insertMessage(tx, {
        conversationId,
        role: "user",
        content: prompt,
        profileId: ctx.profileId,
        model: ctx.model,
        lastInboundMessageId: inbound.id,
        firstInboundMessageId: null,
      });
      return { inboundId: inbound.id };
    }),
  );

  // Finds the stage's prompt row by its inbound (design/crash-recovery.md →
  // Where the turn's row comes from). A stage skips the across-turn check, so
  // its memo leaves the transcript heads out.
  const turnHistory = await steps.run("load-turn-transcript", async () => {
    try {
      const { heads: _, ...history } = await loadTurnHistory(
        {
          runInTx: deps.runInTx,
          agentStore: deps.agentStore,
          transportStore: deps.transportStore,
        },
        { conversationId, turnRow: { kind: "stage_prompt", inboundId } },
      );
      return history;
    } catch (err) {
      if (err instanceof TurnRowMissingError) throw asNonRetriable(err);
      throw err;
    }
  });
  const turn = turnHistory.turn;
  if (turn === null) throw new Error("load-turn-transcript returned no turn row");
  // The stage's message, led by its turn context: the time, and a text reply.
  // A stage runs no auto-recall, so there is nothing to deduplicate, and the
  // block compaction counts is the one the render step stores.
  const turnIndex = turnHistory.messageIds.lastIndexOf(turn.id);
  const turnRow = turnHistory.messages[turnIndex];
  if (turnRow === undefined) {
    throw new Error(`stage prompt message ${turn.id} is missing from the turn's history`);
  }
  const turnContextInput = {
    handledAt: new Date(turn.createdAt),
    timezone: deps.userTimezone,
    context: {
      recalledMemories: [],
      voiceMode: false,
      channelTypes: [],
      announcedCoreMemoryBlocks: [],
    },
    coreMemoryUpdates: NO_CORE_MEMORY_UPDATES,
  };
  const provisionalTurnContext = renderTurnContext(turnContextInput);

  const profile = await deps.runInTx((tx) => deps.agentStore.getProfile(tx, ctx.profileId));
  // Frozen for the stage, as in a chat turn (see `handle-message`).
  const coreMemoryScope = await steps.run("freeze-core-memory-scope", () =>
    loadCoreMemoryScope(
      { runInTx: deps.runInTx, agentStore: deps.agentStore },
      { userId: ctx.userId, profile },
    ),
  );

  const imageTools = deps.imageToolsLoader ? await deps.imageToolsLoader.getTools() : [];
  const skillTools = deps.skillRunner
    ? await buildSkillTools(deps.skillRunner, { userId: ctx.userId, profileId: ctx.profileId })
    : [];
  const subAgentTools = buildSubAgentTools(
    await deps.runInTx((tx) => deps.agentStore.listSubAgents(tx, ctx.userId)),
    deps.resolveProvider,
  );
  const toolSetGlobs = profile?.toolSet ?? [];
  const mcpTools = deps.mcpRegistry
    ? await deps.mcpRegistry.resolveTools({ toolGlobs: toolSetGlobs })
    : [];
  const liveTools = restrictToStage(
    composeTurnTools({
      builtIns: offeredBuiltIns(coreMemoryScope, [
        ...deps.tools.snapshot(),
        ...imageTools,
        ...subAgentTools,
      ]),
      skillTools,
      mcpTools,
      toolSetGlobs,
    }),
    stage.tools,
  );
  // The catalogs above are live reads, re-run on every invocation; the tool
  // table the stage offers and dispatches on is frozen here, the live build
  // supplying only handlers (see `bindFrozenTools`).
  const turnInputs = await steps.run("freeze-turn-inputs", async () => ({
    tools: freezeToolTable(liveTools),
  }));
  const stageTools = bindFrozenTools(turnInputs.tools, liveTools);
  const toolDefs = stageTools.definitions();

  const service = await buildTurnService(
    {
      runInTx: deps.runInTx,
      agentStore: deps.agentStore,
      memory: deps.memory,
      fileWorkspace: deps.fileWorkspace,
    },
    {
      conversationId,
      userId: ctx.userId,
      profile,
      coreMemoryScope,
      coding: deps.codingServiceFactory?.(conversationId),
      skills: deps.skillRunner
        ? createSkillsService({
            runner: deps.skillRunner,
            inngest: deps.publisher,
            conversationId,
            origin: { userId: ctx.userId, profileId: ctx.profileId },
          })
        : undefined,
      scheduling: createSchedulingService({
        runInTx: deps.runInTx,
        agentStore: deps.agentStore,
        userId: ctx.userId,
        profileId: ctx.profileId,
        defaultTimezone: deps.userTimezone,
      }),
      // No pipelines namespace: a stage cannot define, activate or start runs.
      pipelines: undefined,
      retainWriter: deps.runInTx,
    },
  );

  const systemPrompt = await steps.run("assemble-prompt", async () => {
    const context = await loadConversationContext(
      { runInTx: deps.runInTx, agentStore: deps.agentStore },
      { userId: ctx.userId, coreMemoryScope, profile },
    );
    return deps.promptSource.assemble({
      profile,
      rules: context.rules,
      coreMemory: context.coreMemory,
      toolDefinitions: toolDefs,
    });
  });

  const { provider, limits: rowLimits } = await resolveOrFail(deps.resolveProvider, ctx.model);
  // Frozen for the run: a catalog refresh can swap the in-process catalog
  // between invocations, and the budget and compaction policy decide which
  // compaction steps exist.
  const limits = await steps.stepRun("freeze-model-limits", async () =>
    freezeLimits(ctx.model, provider, rowLimits),
  );
  const { budget, compaction, attachmentBudget, maxViewBytes } = limitsPolicy(limits);

  // Until one prefix per conversation, a stage's prefix is its own, so it
  // fixes its own attachment cutoff from none and stores nothing; an advance
  // shows placeholders earlier requests didn't, so the thinking before the
  // stage's row goes with it (design/prompt-caching.md → source (d) → Stage
  // turns).
  const fixed: FixedCutoff =
    attachmentBudget === null
      ? { kind: "kept", cutoff: null }
      : fixAttachmentCutoff({
          messages: turnHistory.messages,
          messageIds: turnHistory.messageIds,
          end: turnIndex,
          current: null,
          budget: attachmentBudget,
          extra: { bytes: 0, images: 0 },
        });
  const attachmentCutoff = fixed.cutoff;
  const renderedView = await renderStoredMessages(
    turnHistory.messages,
    turnHistory.messageIds,
    deps.attachmentReader,
    attachmentCutoff,
  );
  const rendered =
    fixed.kind === "advanced" ? stripThinkingBefore(renderedView, turnIndex) : renderedView;
  const renderedTurn = rendered[turnIndex];
  if (renderedTurn === undefined) throw new Error(`stage prompt message ${turn.id} did not render`);
  const history = rendered.with(
    turnIndex,
    withTurnContext<ContentBlock>(renderedTurn, provisionalTurnContext),
  );

  // Frozen for the run: the persist step below rewrites the row this reads.
  const lastTokens = await steps.stepRun("load-last-tokens", async () => {
    const last = await deps.runInTx((tx) => deps.agentStore.getLastTokens(tx, conversationId));
    return last ?? null;
  });
  const skipBudgetStrategies = shouldSkipCounting(
    lastTokens?.inputTokens ?? null,
    lastTokens?.outputTokens ?? null,
    prompt.length + provisionalTurnContext.length,
    compaction,
  );

  let summaryText: string | null = null;
  let summaryTruncated = false;
  let countCall = 0;
  const compacted = await compactMessages(
    systemPrompt,
    history,
    toolDefs,
    {
      countTokens: (params: CountTokensParams) => {
        countCall += 1;
        return steps.stepRun(`count-tokens-${countCall}`, () =>
          provider.countTokens({ ...params, model: ctx.model }),
        );
      },
      budget,
      policy: compaction,
      maxViewBytes,
      canSummarizePrefix: (candidate) => summarizedSpan(turnHistory.messageIds, candidate) !== null,
      summarize: async (system, msgs) => {
        const resolved =
          ctx.summarizationModel === ctx.model
            ? null
            : await resolveOrFail(deps.resolveProvider, ctx.summarizationModel);
        const summarizationProvider = resolved?.provider ?? provider;
        const summarizationLimits = resolved
          ? resolveLimits(ctx.summarizationModel, resolved.limits)
          : limits;
        // `compactMessages` calls `summarize` at most once per invocation.
        const summarized = await steps.stepRun("summarize-prefix-outcome", async () => {
          const span = await renderForkSpan(deps.attachmentReader, {
            messages: turnHistory.messages.slice(0, msgs.length),
            messageIds: turnHistory.messageIds.slice(0, msgs.length),
            cutoff: attachmentCutoff,
            limits: summarizationProvider.attachmentLimits(summarizationLimits.contextWindow),
            sent: msgs,
          });
          // The stage's own prompt and tools, which its requests send.
          const response = await summarizationProvider.chat(
            summarizationRequest({
              model: ctx.summarizationModel,
              limits: summarizationLimits,
              system,
              tools: toolDefs,
              messages: span,
            }),
          );
          // Under `stage`, since the fork sends the stage's own prefix.
          countServerMismatches(response.inputTransformations ?? [], "stage");
          return { text: extractSummaryText(response.content), stopReason: response.stopReason };
        });
        summaryText = summarized.text;
        summaryTruncated = summarized.stopReason === "max_tokens";
        return summarized.text;
      },
    },
    skipBudgetStrategies,
  );

  const splitIdx = compacted.event?.messagesSummarized ?? 0;
  const span = splitIdx > 0 ? summarizedSpan(turnHistory.messageIds, splitIdx) : null;
  let storedCutoff: string | null = null;
  if (summaryText !== null && span !== null && !summaryTruncated) {
    const text = summaryText;
    // A cached summary is not worth failing the stage over: a permanently
    // failed persist degrades to re-summarizing on the next stage.
    try {
      await steps.stepRun("persist-summary", async () => {
        const { row } = await deps.runInTx((tx) =>
          deps.agentStore.insertOrRecoverSummary(tx, {
            conversationId,
            summary: text,
            throughMessageId: span.cutoff,
            messagesSummarized: span.messageCount,
            model: ctx.summarizationModel,
            source: "turn",
          }),
        );
        return { id: row.id };
      });
      storedCutoff = span.cutoff;
    } catch (err) {
      log.warn(
        { err: loggableError(err) },
        "failed to persist stage conversation summary, continuing the stage",
      );
    }
  }
  // What the stage's assistant rows record of the view its requests sent,
  // which starts after any summary it stored.
  const headView: HeadView = {
    historyStart: historyStart(turnHistory.messageIds, storedCutoff),
    compacted: rewroteWithoutSummary(compacted.event, storedCutoff),
  };

  const turnPosition = findTurnContext(compacted.messages, provisionalTurnContext);
  if (turnPosition === -1) throw new Error("compaction dropped the stage's own message");
  // The stage sends its own system prompt, not the conversation's snapshot,
  // so it announces no core memory.
  const renderedTurnContext = await steps.run("render-turn-context", async () =>
    storeTurnContext(
      { runInTx: deps.runInTx, agentStore: deps.agentStore },
      {
        messageId: turn.id,
        handledAt: turnContextInput.handledAt,
        timezone: turnContextInput.timezone,
        context: {
          recalledMemories: [],
          voiceMode: false,
          channelTypes: [
            ...(await deps.runInTx((tx) =>
              deps.transportStore.getActiveChannelTypes(tx, conversationId),
            )),
          ],
        },
        coreMemoryUpdates: NO_CORE_MEMORY_UPDATES,
      },
    ),
  );
  // A stage sends a prefix of its own, so a view its compaction rewrote may
  // open its transcript.
  const transcript = openTranscript(
    { system: systemPrompt, tools: toolDefs, epoch: "opened" },
    {
      ...compactedView(compacted),
      messages: replaceTurnContext(compacted.messages, turnPosition, renderedTurnContext),
    },
    log,
  );

  // Broadcast, not source routing: a stage answers no inbound a session sent,
  // so it goes to every session on the run's (private) conversation.
  const delivery = await deps.deliveryRouter.prepare({
    conversationId,
    streamKey: args.inngestRunId,
    isPrivate: ctx.isPrivate,
    routing: { kind: "broadcast" },
    ...(profile && {
      streamOpts: { chunkChars: profile.streamChunkChars, allowEdits: profile.streamEdits },
    }),
  });

  let result: AgentLoopResult;
  // Sessions whose stream failed at finish; the reply goes to them again once persisted.
  let unstreamed: ReadonlyArray<string> = [];
  try {
    const looped = await deps.runStreamingAgentLoop({
      provider,
      model: ctx.model,
      transcript,
      tools: stageTools,
      service,
      maxTokens: limits.maxOutputTokens,
      onEvent: (event) => pushOrThrow(delivery, event),
      stepRun: steps.stepRun,
      turnKey: inboundId,
      turnId: null,
      cache: turnCacheIntent(conversationId, "stage"),
      site: "stage",
      prefixViolation: deps.prefixViolation,
      clearToolResults: compaction.clearToolResults,
      turnLogger: log,
    });
    result = match(looped)
      .returnType<AgentLoopResult>()
      .with({ kind: "finished" }, (finished) => finished.result)
      .with({ kind: "turn_failed" }, () => {
        // A stage passes no `turnFailed` check, so this is a bug a retry can't fix.
        throw asNonRetriable(new Error("runAgenticStage: a stage's loop has no turnFailed check"));
      })
      .exhaustive();
    // A degrade drops the iteration that triggered it, so its streamed output
    // comes back off the sessions before the stream closes. The push gets a
    // step so a later boundary's re-invocation doesn't repeat it; the
    // retraction is derived from the loop's durable ledger, so the step
    // exists on every replay that needs it.
    const retraction = result.degraded
      ? computeRetraction(result.streamed, result.newMessages, log)
      : null;
    if (retraction) {
      await steps.run("retract-degraded-output", async () => {
        await pushOrThrow(delivery, { type: "retract", ...retraction });
        return null;
      });
    }
    // A step, so the sessions whose stream failed are known on every later
    // invocation: such a stream may have shown nothing, and replayed
    // iterations re-emit nothing, so the reply reaches them through batch
    // delivery once it is persisted.
    unstreamed = await steps.run("finish-stream", async () => {
      const finished = await delivery.finish();
      if (finished.isOk()) return [];
      log.warn({ failures: finished.error.failures }, "stream delivery failed at finish");
      return finished.error.failures.map((failure) => failure.sessionId);
    });
  } catch (err) {
    // The loop's error decides the retry, so a failed abort is only logged.
    const aborted = await delivery.abort(err instanceof Error ? err.message : "Unknown error");
    if (aborted.isErr()) log.warn({ err: aborted.error }, "stream delivery failed at abort");
    if (!isRetriableProviderError(err)) throw asNonRetriable(err);
    // Rethrown unwrapped: a permanently failed step surfaces as Inngest's
    // StepError, whose identity the engine's non-retriable detection needs.
    throw err;
  }

  const stageMessage = await steps.run("persist-new-messages", async () => {
    const persisted = await persistStageMessages(deps, {
      conversationId,
      inboundId,
      profileId: ctx.profileId,
      model: ctx.model,
      result,
      headView,
    });
    // After the write, so a transaction that keeps failing counts nothing,
    // and only when it wrote the stage's rows and their heads.
    if (persisted.id !== null) reportInTurnViolation(result.requests, "stage", log);
    return persisted;
  });

  // The target check sits inside the step so the step exists on every replay.
  await steps.run("batch-delivery", async () => {
    // A degraded turn has no reply text to deliver; its failure notice follows.
    if (!result.degraded && delivery.hasBatchTargets()) {
      const context = stageMessage.id === null ? null : { messageId: stageMessage.id };
      await delivery.deliverBatch(result.text, context);
    }
    return null;
  });

  // Through the target's batch `deliver`, in a step whose retries can outlast
  // a Telegram wait the stream handle gave up on.
  if (!result.degraded && unstreamed.length > 0 && result.text.length > 0) {
    const sessions = unstreamed;
    await steps.run("redeliver-unstreamed", async () => {
      await delivery.deliverUnstreamed(sessions, result.text);
      return null;
    });
  }

  if (result.degraded) {
    return { kind: "failed", failure: { reason: "turn_degraded", detail: result.degraded.reason } };
  }
  // The partial reply stands in the transcript and was delivered, but it is
  // not the stage's output: an artifact extracted from it would look finished.
  if (result.truncated) {
    return { kind: "failed", failure: { reason: "turn_truncated", detail: null } };
  }

  const extracted = await steps.stepRun("extract-artifact", async () => {
    const artifact = await extractStageArtifact({
      output: stage.output,
      finalText: result.text,
      provider,
      model: ctx.model,
      stageId,
    });
    return artifact.isOk()
      ? { ok: true as const, artifact: artifact.value }
      : { ok: false as const, detail: artifact.error.detail };
  });
  if (!extracted.ok) {
    return { kind: "failed", failure: { reason: "artifact_invalid", detail: extracted.detail } };
  }
  return { kind: "completed", artifact: extracted.artifact };
}

/**
 * The stage's new messages, each assistant row with its transcript head. A
 * turn that degraded on its first iteration kept nothing to write.
 */
async function persistStageMessages(
  deps: Pick<AgenticStageDeps, "runInTx" | "agentStore">,
  args: {
    conversationId: string;
    inboundId: string;
    profileId: string;
    model: string;
    result: AgentLoopResult;
    headView: HeadView;
  },
): Promise<{ id: string | null }> {
  const { result } = args;
  if (result.newMessages.length === 0) return { id: null };
  // Hashed in the step body, so a replay of the persisted stage hashes nothing.
  const heads = rowHeads(result.requests, result.newMessages, args.headView);
  const { id } = await deps.runInTx((tx) =>
    deps.agentStore.insertMessages(tx, {
      conversationId: args.conversationId,
      messages: R.zip(result.newMessages, heads).map(([message, transcriptHead]) => ({
        ...toStoredMessage(message),
        ...(transcriptHead !== null && { transcriptHead }),
      })),
      profileId: args.profileId,
      model: args.model,
      lastInboundMessageId: args.inboundId,
      lastMessageInputTokens: result.usage.inputTokens,
      lastMessageOutputTokens: result.usage.outputTokens,
    }),
  );
  return { id };
}
