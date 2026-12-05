import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { inngest } from "../inngest/client.js";
import { conversationTurnConcurrency } from "../inngest/concurrency.js";
import { type EventPublisher, fromStepTools } from "../inngest/durable.js";
import { inboundReady, responseReady } from "../inngest/events.js";
import type { LlmProviderResolver } from "../llm/resolver.js";
import { logger } from "../logger.js";
import type { McpRegistry } from "../mcp/registry.js";
import type { MemoryProvider } from "../memory/provider.js";
import type { SkillRunner } from "../skills/runner.js";
import type { AttachmentStore } from "../transport/attachment-store.js";
import type { DeliveryRouter } from "../transport/delivery-router.js";
import type { TransportStore } from "../transport/store/index.js";
import type { VoiceProviderResolver } from "../voice/resolver.js";
import type { AttachmentReader } from "./attachments/attachment-reader.js";
import type { NormalizeArrivalDeps } from "./attachments/normalize-arrival.js";
import type { CodingService } from "./coding/service.js";
import type { DebounceConfig } from "./debounce.js";
import { admitTurn } from "./handle-message/admit-turn.js";
import { assembleTurnContext } from "./handle-message/assemble-turn-context.js";
import { buildChatTurnService } from "./handle-message/chat-turn-service.js";
import { checkTurnHead } from "./handle-message/check-turn-head.js";
import { compactTurn } from "./handle-message/compact-turn.js";
import { deliverReply } from "./handle-message/deliver-reply.js";
import { finalizeTurnContext } from "./handle-message/finalize-turn-context.js";
import { freezeTurnInputs } from "./handle-message/freeze-turn-inputs.js";
import { batchCursors, routingKindOf } from "./handle-message/inbound-batch.js";
import { isTurnSuperseded } from "./handle-message/is-turn-superseded.js";
import { loadTurnTranscript } from "./handle-message/load-turn-transcript.js";
import { persistTurn } from "./handle-message/persist-turn.js";
import { recordUserMessage } from "./handle-message/record-user-message.js";
import { renderTurnView } from "./handle-message/render-turn-view.js";
import { reportTurnFailure } from "./handle-message/report-turn-failure.js";
import { resolveTurnModel } from "./handle-message/resolve-turn-model.js";
import { runTurnLoop } from "./handle-message/run-turn-loop.js";
import type { ImageToolsLoader } from "./image-tools-loader.js";
import type { StreamingAgentLoopParams, StreamingLoopOutcome } from "./loop.js";
import type { PipelineRunStore, PipelineStore } from "./pipeline/store/index.js";
import type { PromptSource } from "./prompt.js";
import type { Service } from "./service.js";
import type { AgentStore } from "./store/index.js";
import type { StoredContent } from "./stored-content.js";
import { historyStart } from "./system-prompt-snapshot.js";
import type { ToolRegistry } from "./tools.js";
import type { PrefixViolationPolicy } from "./transcript-head.js";
import { createTurnStepRunner } from "./turn-step-runner.js";

export interface HandleMessageDeps {
  runInTx: Transactor;
  /** What the turn's `response/ready` and its skills and pipeline services emit through. */
  publisher: EventPublisher;
  agentStore: AgentStore;
  transportStore: TransportStore;
  /**
   * Per-turn provider lookup. Resolved against `snapshot.model` after the
   * `load-turn-snapshot` step so each turn dispatches to whichever
   * provider serves the conversation's currently selected model. The
   * production resolver in `src/llm/resolver.ts` memoizes by model — the
   * decrypted-secret + adapter cost is paid once per (process, model)
   * pair, not per turn.
   */
  resolveProvider: LlmProviderResolver;
  tools: ToolRegistry;
  /**
   * Per-turn loader for the `generate_image` tool set. Re-queries
   * `image_providers` + `image_models` on every call so wizard / CLI
   * mutations surface without a process restart. Optional only because some
   * unit tests bypass image gen entirely; production wiring always populates
   * it. Cached adapter instances live on the loader, so the per-turn cost is
   * two cheap selects on small tables.
   */
  imageToolsLoader?: ImageToolsLoader;
  memory: MemoryProvider;
  promptSource: PromptSource;
  fileService: Service["files"];
  attachments: AttachmentStore;
  /** Renders stored attachment refs, through the process's memo. */
  attachmentReader: AttachmentReader;
  /** Screens and normalizes inbound images at arrival. */
  images: NormalizeArrivalDeps["images"];
  debounceConfig: DebounceConfig;
  deliveryRouter: DeliveryRouter;
  runStreamingAgentLoop: (params: StreamingAgentLoopParams) => Promise<StreamingLoopOutcome>;
  /**
   * Optional factory that constructs a coding service scoped to this turn's
   * conversation. Bootstrap supplies it when the sandbox module is
   * initialized; absent when SANDBOX_RUNTIME is unset (dev without
   * coding-delegation).
   */
  codingServiceFactory?: (conversationId: string) => CodingService;
  /**
   * Skills runtime — drives both the per-turn dynamic tool list rebuild
   * (one tool per registered skill) and the `Service.skills` namespace that
   * `register_skill` calls through. Optional only because some unit tests
   * skip skills wiring entirely; production wiring always populates it.
   */
  skillRunner?: SkillRunner;
  /**
   * MCP client registry. Resolves the per-turn MCP tool list against the
   * profile's `toolSet` globs and the configured `toolBudget`. Optional —
   * absent when no MCP servers are configured (or in unit tests that don't
   * exercise MCP). When undefined, no MCP tools are surfaced.
   */
  mcpRegistry?: McpRegistry;
  /**
   * Lazy voice resolver — returns a `VoiceBundle` (TTS + STT providers and
   * their model/voice ids) when `voice_config` is present and both
   * providers can be constructed. Called once per turn at the orchestrator
   * top so a single bundle threads through STT (transcribe-voice step),
   * voice-mode resolution, and TTS (voice-delivery step). Optional only
   * because some unit tests bypass voice entirely; production wiring
   * always populates it. See `src/voice/resolver.ts`.
   */
  voiceResolver?: VoiceProviderResolver;
  /**
   * IANA timezone used as the default when an agent tool (e.g.
   * `schedule_task`) doesn't supply one. Sourced from `env.USER_TIMEZONE`
   * — single-user POSIX-style convention, same value the prompt source
   * already surfaces to the LLM. See design/scheduling.md.
   */
  userTimezone: string;
  /**
   * Store behind the `Service.pipelines` namespace (`define_pipeline` /
   * `activate_pipeline` / `list_pipelines`). Optional only because some
   * unit tests skip pipelines wiring; production wiring always populates
   * it. See design/pipelines.md.
   */
  pipelineStore?: PipelineStore;
  /**
   * Run store behind `start_pipeline`. Optional for the same reason as
   * `pipelineStore`; without it `start` returns `runs_unavailable`.
   */
  pipelineRunStore?: PipelineRunStore;
  /**
   * Channel types whose adapter posts pipeline gate keyboards. A pipeline
   * with checkpoints only starts when one of the user's reachable channels
   * is of such a type.
   */
  pipelineGateChannelTypes?: ReadonlySet<string>;
  /**
   * What the transcript head checks do on an unexplained divergence
   * (design/prompt-caching.md → Head check): production reopens an epoch,
   * unit tests throw.
   */
  prefixViolation: PrefixViolationPolicy;
}

/**
 * Main message pipeline — thin orchestration only.
 *
 * Receives inbound/ready events (debounce router has decided it's time to
 * process) and runs the turn's phases in order: admission, the user message,
 * the transcript, the frozen turn inputs, the head check, context assembly and
 * compaction, the agent loop, persistence, delivery, and the post-turn events.
 * Each phase plans its own steps; their ids, order and memoized shapes are the
 * durability map in design/crash-recovery.md.
 */
export function createHandleMessage(deps: HandleMessageDeps) {
  return inngest.createFunction(
    {
      id: "handle-message",
      triggers: [inboundReady],
      retries: 2,
      concurrency: conversationTurnConcurrency,
      onFailure: async ({ event, error, step }) => {
        const { conversationId, triggerInboundId } = event.data.event.data;
        await reportTurnFailure(fromStepTools(step), deps, {
          conversationId,
          triggerInboundId,
          runId: event.data.run_id,
          error,
        });
      },
    },
    async ({ event, step, runId }) => {
      const { conversationId, triggerInboundId } = event.data;
      const durable = fromStepTools(step);

      // Per-turn child logger — every emission inside the agent loop inherits
      // `runId` + `conversationId` so the evolution failure-reflector can join
      // logs to `conversation/degraded` events. See design/agent-resilience.md.
      const turnLogger = logger.child({ runId, conversationId });

      const admission = await admitTurn(
        durable,
        { ...deps, resumePolicy: deps.debounceConfig.resumePolicy },
        { conversationId, triggerInboundId, turnLogger },
      );
      if (admission.kind === "skipped") {
        return { status: "skipped", reason: admission.reason };
      }
      const { conv, lastAssistant, snapshot, inboundMessages } = admission;
      const { userId, profileId } = conv;
      const { maxInboundId, firstInboundId } = batchCursors(inboundMessages);
      const routingKind = routingKindOf(conversationId, inboundMessages);

      // Voice bundle resolved once per turn (one indexed singleton read +
      // two secret lookups; cached by content hash inside the resolver so
      // steady-state cost is negligible). Re-runs on replay — providers
      // aren't durable, but step.run still caches transcript / audio
      // results downstream, so the upstream APIs aren't re-billed. Config
      // edits between attempts surface on the next non-cached step.
      const voiceBundle = await deps.voiceResolver?.();

      const { substitutedMessages } = await recordUserMessage(durable, deps, {
        conversationId,
        inboundMessages,
        voiceBundle,
        snapshot,
        maxInboundId,
        firstInboundId,
      });

      // The rows the turn loaded. The transcript the loop sends opens from
      // them once the epoch is settled: `finalized.transcript`.
      const transcript = await loadTurnTranscript(durable, deps, {
        conversationId,
        turnInboundId: maxInboundId,
      });

      const frozen = await freezeTurnInputs(durable, deps, {
        conversationId,
        runId,
        userId,
        profileId,
        conversation: conv,
        routing: {
          maxInboundId,
          prevCursor: lastAssistant?.lastInboundMessageId ?? null,
          kind: routingKind,
        },
        voiceBundle,
        lastInboundContent: inboundMessages.at(-1)?.content ?? "",
      });
      const { profile, coreMemoryScope, delivery, loadedSystemPrompt } = frozen;

      // ──── Streaming section: bare-body glue + in-loop durable steps ────

      const service = await buildChatTurnService(deps, {
        conversationId,
        userId,
        profileId,
        profile,
        coreMemoryScope,
        model: snapshot.model,
        toolDefs: frozen.toolDefs,
      });

      // In-turn durable boundary wrapper — per-step-kind retry policy lives in
      // `createTurnStepRunner`.
      const stepRun = createTurnStepRunner(durable.run, { cursor: maxInboundId });

      // Ahead of the view, whose attachment cutoff reads the route's frozen limits.
      const turnModel = await resolveTurnModel(stepRun, deps.resolveProvider, snapshot.model);

      const view = await renderTurnView(deps, {
        transcript,
        turnModel,
        snapshot: loadedSystemPrompt.snapshot,
        substitutedMessages,
      });

      const head = checkTurnHead({
        transcript,
        view,
        snapshot: loadedSystemPrompt.snapshot,
        toolDefs: frozen.toolDefs,
        policy: deps.prefixViolation,
      });

      const context = await assembleTurnContext(stepRun, service, {
        userId,
        autoRecallMode: profile?.autoRecall ?? "heuristic",
        substitutedMessages,
        transcript,
        view,
        loadedSystemPrompt,
        head,
        voiceMode: frozen.voiceMode,
        coreMemoryScope,
        timezone: deps.userTimezone,
        turnLogger,
      });

      const compacted = await compactTurn(stepRun, deps, {
        conversationId,
        turnModel,
        summarizationModel: snapshot.summarizationModel,
        system: context.continuing?.rendered ?? loadedSystemPrompt.rendered,
        messages: context.messages,
        toolDefs: frozen.toolDefs,
        messageIds: transcript.history.messageIds,
        storedMessages: transcript.history.messages,
        attachmentCutoff: view.cutoff.cutoff,
        newContentChars:
          storedChars(transcript.history.messages[view.turnIndex]?.content ?? "") +
          context.provisionalTurnContext.length,
        delivery,
        turnLogger,
      });

      const finalized = await finalizeTurnContext(durable, frozen.systemPromptDeps, {
        compacted: compacted.view,
        provisionalTurnContext: context.provisionalTurnContext,
        transcript,
        view,
        continuing: context.continuing,
        storedCutoff: compacted.storedCutoff,
        rewroteView: compacted.rewroteView,
        loadedSystemPrompt,
        head,
        toolDefs: frozen.toolDefs,
        systemPromptArgs: frozen.systemPromptArgs,
        recalledMemories: context.recalledMemories,
        handledAt: context.handledAt,
        voiceMode: frozen.voiceMode,
        coreMemoryScope,
        timezone: deps.userTimezone,
        turnLogger,
      });

      const lastAnsweredMessageId = lastAssistant?.id ?? null;
      const looped = await runTurnLoop(durable, stepRun, deps.runStreamingAgentLoop, {
        conversationId,
        turnModel,
        transcript: finalized.transcript,
        tools: frozen.turnTools,
        service,
        delivery,
        firstInboundId,
        superseded: () =>
          isTurnSuperseded(deps, {
            conversationId,
            cursor: maxInboundId,
            afterMessageId: lastAnsweredMessageId,
          }),
        prefixViolation: deps.prefixViolation,
        turnLogger,
      });
      if (looped.kind === "superseded") {
        // Another reply owned this batch's inbounds before an iteration
        // streamed; the persist check would refuse this turn's reply.
        turnLogger.warn("another reply owns this turn's inbounds; stopped before streaming");
        return { status: "skipped" as const, reason: "superseded" as const };
      }
      const { result, unstreamed } = looped;

      turnLogger.info(
        {
          model: result.model,
          iterations: result.iterations,
          usage: result.usage,
        },
        "agent loop complete",
      );

      const persisted = await persistTurn(durable, deps, {
        conversationId,
        runId,
        triggerInboundId,
        snapshot,
        maxInboundId,
        lastAnsweredMessageId,
        priorCooldown: conv.cooldownState,
        result,
        // The view the turn's requests sent starts after any summary it stored.
        view: {
          historyStart: historyStart(transcript.history.messageIds, compacted.storedCutoff),
          compacted: compacted.rewroteView,
        },
        turnLogger,
      });

      return match(persisted)
        .with({ kind: "superseded" }, async () => {
          // Another reply owns this batch's inbounds; nothing was persisted,
          // so nothing is delivered or announced.
          turnLogger.warn("another reply owns this turn's inbounds; reply not persisted");
          return { status: "skipped" as const, reason: "superseded" as const };
        })
        .with({ kind: "persisted" }, async ({ messageId }) => {
          await deliverReply(durable, deps, {
            conversationId,
            delivery,
            result,
            batchDelivery: frozen.batchDelivery,
            unstreamed,
            voiceMode: frozen.voiceMode,
            voiceBundle,
            turnLogger,
          });

          // ──── DURABLE: notify (idle timer, stage runner — not delivery) ────

          // A failed announcement costs this reply's idle window only: the
          // reply is persisted and delivered, and the next reply arms a new
          // window. The publisher sends Inngest's copy before the dispatcher's,
          // so the stage runner's wait still sees it when only Temporal fails.
          await durable.run(
            "send-response",
            async (): Promise<{ kind: "announced" } | { kind: "unannounced" }> => {
              try {
                await deps.publisher.send({
                  ...responseReady.create({ conversationId, messageId }),
                  id: `response-ready-${messageId}`,
                });
                return { kind: "announced" };
              } catch (err) {
                turnLogger.error(
                  { err, conversationId, messageId },
                  "response/ready not published; this reply arms no idle timer",
                );
                return { kind: "unannounced" };
              }
            },
          );

          // ──── RESUME POLICY ────

          if (deps.debounceConfig.resumePolicy === "flush") {
            // Process any remaining unbatched messages immediately (no debounce wait)
            await durable.sendEvent(
              "flush",
              inboundReady.create({ conversationId, triggerInboundId: null }),
            );
          }
          // "debounce": queued inbound/ready events fire naturally when concurrency lock releases
          // "await_input": guard 2 catches all buffered events; new input triggers fresh debounce

          return { status: "processed" as const, conversationId };
        })
        .exhaustive();
    },
  );
}

/** A stored row's size in characters, as the compaction estimate reads new content. */
function storedChars(content: StoredContent): number {
  return typeof content === "string" ? content.length : JSON.stringify(content).length;
}
