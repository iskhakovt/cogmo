import { err, ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { Durable } from "../../inngest/durable.js";
import { logger } from "../../logger.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { AttachmentStore } from "../../transport/attachment-store.js";
import type { DeliveryHandle, DeliveryRouter } from "../../transport/delivery-router.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { VoiceBundle, VoiceProviderResolver } from "../../voice/resolver.js";
import { loadTurnHistoryUnder } from "../conversation/load-turn-history.js";
import type { AgentStore } from "../store/index.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { Turn } from "../store/turns.js";
import { refOriginals } from "../stored-content.js";
import type { Transcript } from "../transcript.js";
import { failEmptiedTurn } from "../turn/admit-wake.js";
import type { RecordTurnUserMessageError } from "../turn/record-turn-user-message.js";
import {
  batchCursors,
  type InboundRow,
  type SubstitutedInbound,
  substituteTranscripts,
  turnRouting,
} from "./inbound-batch.js";
import { markTurnOriginals, rejectionOf } from "./mark-rejected-attachments.js";
import { type PreparationFence, preparationFence } from "./preparation-fence.js";
import { type PrepareTurnViewDeps, prepareTurnView } from "./prepare-turn-view.js";
import {
  type ProviderFailure,
  type ProviderFailureKind,
  type ProviderFailures,
  recordProviderFailures,
} from "./provider-failure.js";
import {
  type RecordUserMessageDeps,
  transcribeVoice,
  writeTurnUserRow,
} from "./record-user-message.js";
import type { PrepareTurnArgs } from "./turn-activities.js";
import { viewRewriteOf } from "./view-rewrite.js";

export interface PrepareTurnDeps
  extends Omit<PrepareTurnViewDeps, "deliveryRouter" | "shouldSummarize" | "abandoned" | "isStop">,
    RecordUserMessageDeps {
  agentStore: AgentStore;
  transportStore: TransportStore;
  attachments: AttachmentStore;
  /** Read for the reply targets' voice capability only: preparation opens no stream. */
  deliveryRouter: Pick<DeliveryRouter, "resolveReplyTargets">;
  voiceResolver?: VoiceProviderResolver;
  /** Where the `rows_deleted` Fail records the settlement wake it owes. */
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/** A prepared turn's voice decision, or a turn that failed before it was prepared. */
export type PreparedTurn = { kind: "prepared"; voice: boolean } | { kind: "turn_failed" };

/**
 * Why a turn couldn't be prepared, by the provider failure that stopped it
 * (`ProviderFailureKind`): `provider_unavailable` retries, then pauses;
 * `auth` and `billing` pause; `bad_request` fails the turn
 * (design/turn-workflow.md → Activities).
 */
export type PrepareTurnError = { kind: ProviderFailureKind };

/**
 * What {@link buildTurnInputs} settled: the inputs to freeze and the transcript
 * they rebuild; a turn that failed; or `superseded`, an attempt that found
 * another attempt's summary or inputs before its summarization call and left
 * its own view unsettled.
 */
export type BuiltTurn =
  | {
      kind: "built";
      inputs: FrozenTurnInputsValue;
      transcript: Transcript;
      /** The originals the view sent as attachments, none of them rejected when it loaded. */
      sentOriginals: string[];
    }
  | { kind: "turn_failed" }
  | { kind: "superseded" };

/** How many times one call builds afresh after finding itself superseded. */
const MAX_BUILDS = 3;

/**
 * Prepare an admitted turn for its first iteration: its user row, the view
 * its requests send (summarization and compaction, the system-prompt epoch,
 * the stored turn context) and its frozen inputs, `turn_inputs`, written
 * last. Idempotent on those rows: a turn whose inputs are stored returns
 * their voice decision and writes nothing, and a re-run of a partial attempt
 * finds each committed row by its key and writes it no second time
 * (design/turn-workflow.md → Activities). An attempt that finds another's
 * summary or inputs before its summarization call abandons its build and
 * builds again over them, at most `MAX_BUILDS` times; a turn still
 * unsettled after the last build throws.
 *
 * `turn_failed` for a turn that failed before its inputs were frozen, and
 * for an attempt of a generation the turn has resumed past: a late attempt
 * from before a pause, which builds and freezes nothing.
 */
export async function prepareTurn(
  deps: PrepareTurnDeps,
  args: PrepareTurnArgs,
): Promise<Result<PreparedTurn, PrepareTurnError>> {
  // One read more than builds: what the last build left settled is returned too.
  for (let build = 0; ; build++) {
    const { turn, inputs } = await deps.runInTx(async (tx) => ({
      turn: await deps.agentStore.getTurn(tx, args.turnId),
      inputs: await deps.agentStore.getTurnInputs(tx, args.turnId),
    }));
    if (turn === undefined) throw new Error(`prepareTurn: no turn ${args.turnId}`);
    const outcome = await match(turn)
      .returnType<Promise<Result<PreparedTurn, PrepareTurnError> | null>>()
      // A paused turn is not runnable: a late attempt of the generation before the pause stops.
      .with({ status: P.union("failed", "paused", "interrupted") }, async () =>
        ok({ kind: "turn_failed" }),
      )
      .with({ status: "completed" }, async () => ok(storedDecision(turn.id, inputs)))
      .with({ status: "open", pauses: P.when((pauses) => pauses > args.generation) }, async () =>
        ok({ kind: "turn_failed" }),
      )
      .with({ status: "open" }, async (open) => {
        if (inputs !== undefined) return ok({ kind: "prepared", voice: inputs.voiceMode });
        if (build === MAX_BUILDS) {
          throw new Error(
            `prepareTurn: turn ${args.turnId} still unprepared after ${MAX_BUILDS} builds`,
          );
        }
        return buildAndFreeze(deps, open);
      })
      .exhaustive();
    if (outcome !== null) return outcome;
  }
}

/**
 * A completed turn's stored decision. A turn completes only through
 * `persistTurn`, after its inputs are stored, so a completed turn without them
 * is a bug.
 */
function storedDecision(
  turnId: string,
  inputs: Pick<FrozenTurnInputsValue, "voiceMode"> | undefined,
): PreparedTurn {
  if (inputs === undefined) throw new Error(`prepareTurn: turn ${turnId} completed unprepared`);
  return { kind: "prepared", voice: inputs.voiceMode };
}

/** Build an open turn's inputs and store them; null for a build to run again. */
async function buildAndFreeze(
  deps: PrepareTurnDeps,
  turn: Extract<Turn, { status: "open" }>,
): Promise<Result<PreparedTurn, PrepareTurnError> | null> {
  const built = await buildTurnInputs(deps, { turn });
  if (built.isErr()) return err(built.error);
  return match(built.value)
    .returnType<Promise<Result<PreparedTurn, PrepareTurnError> | null>>()
    .with({ kind: "turn_failed" }, async () => ok({ kind: "turn_failed" }))
    .with({ kind: "superseded" }, async () => null)
    .with({ kind: "built" }, async ({ inputs, sentOriginals }) => {
      const frozen = await freezeInputs(deps, turn, inputs, sentOriginals);
      return frozen === null ? null : ok(frozen);
    })
    .exhaustive();
}

/**
 * Store the turn's inputs while it is open at the generation the build read,
 * under the conversation's lock, which a turn's failure, a pause and another
 * attempt's freeze take too: `turn_failed` once it failed or paused since,
 * the stored decision once another attempt froze it (a completed turn
 * included), and null,
 * to build again, when an original the view sent was marked rejected since it
 * loaded, since every rebuild renders that original's placeholder.
 */
async function freezeInputs(
  deps: PrepareTurnDeps,
  turn: Extract<Turn, { status: "open" }>,
  inputs: FrozenTurnInputsValue,
  sentOriginals: ReadonlyArray<string>,
): Promise<PreparedTurn | null> {
  return deps.runInTx(async (tx) => {
    const locked = await deps.agentStore.lockConversationForTurn(tx, turn.conversationId);
    if (locked === undefined)
      throw new Error(`prepareTurn: no conversation ${turn.conversationId}`);
    const current = await deps.agentStore.getTurn(tx, turn.id);
    if (current === undefined) throw new Error(`prepareTurn: no turn ${turn.id}`);
    const frozen = await deps.agentStore.getTurnInputs(tx, turn.id);
    return match(current)
      .returnType<Promise<PreparedTurn | null>>()
      .with({ status: P.union("failed", "paused", "interrupted") }, async () => ({
        kind: "turn_failed",
      }))
      .with({ status: "completed" }, async () => storedDecision(turn.id, frozen))
      .with({ status: "open", pauses: P.when((pauses) => pauses !== turn.pauses) }, async () => ({
        kind: "turn_failed",
      }))
      .with({ status: "open" }, async () => {
        if (frozen !== undefined) return { kind: "prepared", voice: frozen.voiceMode };
        const rejected =
          sentOriginals.length === 0
            ? []
            : await deps.transportStore.listRejectedAttachmentOriginals(tx, [...sentOriginals]);
        if (rejected.length > 0) return null;
        const stored = await deps.agentStore.insertOrRecoverTurnInputs(tx, turn.id, inputs);
        return { kind: "prepared", voice: stored.voiceMode };
      })
      .exhaustive();
  });
}

/**
 * Write an open turn's user row and settle its view, as `prepareTurn` does
 * before it freezes the inputs this returns. The transcript is the one those
 * inputs rebuild (`rebuildTurnView`).
 *
 * Each write is keyed so a re-run finds it: the user row on
 * `turns.user_message_id`, whose presence also skips transcription and
 * arrival; the summary on its conversation and cutoff, under which a re-run
 * then loads its history; the epoch on the turn's user row; the turn context
 * on the same row, whose stored voice decision the inputs carry. A provider
 * failure the recorder threw is its kind, unless another attempt settled the
 * turn first (`superseded`); a `bad_request` on the turn's first count marks
 * the originals its rows carried rejected first. Anything else throws.
 *
 * @public `prepareTurn` stores what this builds; the view's tests compare its
 * transcript with the rebuild.
 */
export async function buildTurnInputs(
  deps: PrepareTurnDeps,
  args: { turn: Extract<Turn, { status: "open" }> },
): Promise<Result<BuiltTurn, PrepareTurnError>> {
  const { turn } = args;
  const steps = stepTracker();
  const failures = recordProviderFailures(steps.current);
  const turnLogger = logger.child({ turnId: turn.id, conversationId: turn.conversationId });
  const fence = preparationFence(deps, turn);
  // The fence wraps the recorder, so a stop is never recorded as a provider's failure.
  const recording: BuildDeps = {
    ...deps,
    agentStore: fence.guardWrites(deps.agentStore),
    resolveProvider: fence.resolver(failures.resolver(deps.resolveProvider)),
    memory: fence.memory(failures.memory(deps.memory)),
    deliveryRouter: preparationDelivery(deps.deliveryRouter),
    shouldSummarize: fence.shouldSummarize,
    abandoned: fence.superseded,
    isStop: (error) => error === fence.stop,
  };
  const gate = { failures, fence };
  try {
    const built = await build(recording, steps, gate, turn, turnLogger);
    return await match(built)
      .returnType<Promise<Result<BuiltTurn, PrepareTurnError>>>()
      .with({ kind: "provider_failed" }, () =>
        failed(deps, fence, turn, expectFailure(failures), turnLogger),
      )
      // No speech-to-text configured is the operator's to fix, as a route's credentials are.
      .with({ kind: "no_stt" }, () =>
        failed(deps, fence, turn, { kind: "auth", status: null, step: null }, turnLogger),
      )
      .with({ kind: "built" }, { kind: "turn_failed" }, { kind: "superseded" }, async (b) => ok(b))
      .exhaustive();
  } catch (error) {
    // Matched by reference: a callee that wraps the stop surfaces as a plain
    // throw, and the activity's retry reads the turn settled.
    if (error === fence.stop) return ok({ kind: "superseded" });
    if (!failures.owns(error)) throw error;
    return failed(deps, fence, turn, expectFailure(failures), turnLogger);
  }
}

type BuildDeps = Omit<PrepareTurnDeps, "deliveryRouter"> & PrepareTurnViewDeps;

/** What `build` ends in: a provider failure is read from the recorder. */
type BuildOutcome = BuiltTurn | { kind: "provider_failed" } | { kind: "no_stt" };

/** A step runner that runs each body inline and names the step whose body is running. */
function stepTracker(): Pick<Durable, "run"> & { current: () => string | null } {
  let current: string | null = null;
  const run: Durable["run"] = async (id, body) => {
    const outer = current;
    current = id;
    try {
      return await body();
    } finally {
      current = outer;
    }
  };
  return { run, current: () => current };
}

function expectFailure(failures: ProviderFailures): ProviderFailure {
  const failure = failures.first();
  if (failure === null)
    throw new Error("prepareTurn: a provider failure was reported, none recorded");
  return failure;
}

/**
 * The failure as `prepareTurn` returns it, while no other attempt has
 * settled the turn: under the conversation's lock, a turn no longer `open`, or
 * one whose inputs are stored, is `superseded`, for the caller to return what
 * the rows hold. A `bad_request` or 413 on the turn's first count marks the
 * originals the turn's rows carried rejected in the same transaction, so the
 * next turn sends their placeholders.
 */
async function failed(
  deps: PrepareTurnDeps,
  fence: PreparationFence,
  turn: Extract<Turn, { status: "open" }>,
  failure: ProviderFailure,
  turnLogger: Logger,
): Promise<Result<BuiltTurn, PrepareTurnError>> {
  const rejection =
    failure.kind === "bad_request" && failure.status !== null && failure.step !== null
      ? rejectionOf({ status: failure.status, step: failure.step })
      : null;
  const settled = await deps.runInTx(async (tx) => {
    if (await fence.settledUnderLock(tx)) return { kind: "superseded" } as const;
    const marked =
      rejection === null
        ? 0
        : await markTurnOriginals(tx, deps, {
            conversationId: turn.conversationId,
            executionKey: turn.executionKey,
            rejection,
          });
    return { kind: "failed", marked } as const;
  });
  return match(settled)
    .returnType<Result<BuiltTurn, PrepareTurnError>>()
    .with({ kind: "superseded" }, (superseded) => ok(superseded))
    .with({ kind: "failed" }, ({ marked }) => {
      turnLogger.warn(
        { kind: failure.kind, status: failure.status, step: failure.step },
        "the turn's preparation failed",
      );
      if (marked > 0) {
        turnLogger.info({ rejection, marked }, "the provider refused the turn's attachments");
      }
      return err({ kind: failure.kind });
    })
    .exhaustive();
}

/**
 * The delivery router as preparation reads it: the voice capability of the
 * turn's reply targets, through `resolveReplyTargets`, with no stream opened.
 * What compaction pushes, the summarization banner, is dropped: a turn on
 * Temporal streams only through an iteration's fenced handle
 * (design/turn-workflow.md → Streaming and delivery).
 */
function preparationDelivery(
  router: Pick<DeliveryRouter, "resolveReplyTargets">,
): Pick<DeliveryRouter, "prepare"> {
  return {
    prepare: async (ctx) => {
      const targets = await router.resolveReplyTargets(ctx);
      return capabilityHandle(targets.some((target) => target.voice));
    },
  };
}

function capabilityHandle(voice: boolean): DeliveryHandle {
  const nothing = async () => ok(undefined);
  const delivers = async () => {
    throw new Error("a turn's preparation delivers nothing");
  };
  return {
    push: nothing,
    finish: nothing,
    abort: nothing,
    streamCoverage: () => [],
    hasBatchTargets: () => false,
    deliverBatch: delivers,
    deliverUnstreamed: delivers,
    canDeliverVoice: () => voice,
  };
}

async function build(
  deps: BuildDeps,
  steps: Pick<Durable, "run">,
  gate: { failures: ProviderFailures; fence: PreparationFence },
  turn: Extract<Turn, { status: "open" }>,
  turnLogger: Logger,
): Promise<BuildOutcome> {
  const { conversationId } = turn;
  const { conversation, profile, inboundMessages } = await deps.runInTx(async (tx) => {
    const conv = await deps.agentStore.getConversation(tx, conversationId);
    if (conv === undefined) throw new Error(`prepareTurn: no conversation ${conversationId}`);
    return {
      conversation: conv,
      profile: await deps.agentStore.getProfile(tx, conv.profileId),
      inboundMessages: await deps.agentStore.listInboundRows(tx, turn.inboundIds),
    };
  });
  if (profile === undefined) throw new Error(`prepareTurn: no profile ${conversation.profileId}`);
  if (inboundMessages.length === 0 && turn.userMessageId === null) return failEmptied(deps, turn);
  const snapshot = {
    profileId: conversation.profileId,
    model: profile.model,
    summarizationModel: profile.summarizationModel ?? profile.model,
  };
  const voiceBundle = gate.fence.voice(gate.failures.voice(await deps.voiceResolver?.()));

  const recorded = await recordUserRow(deps, {
    turn,
    inboundMessages,
    voiceBundle,
    snapshot,
  });
  if (recorded.isErr()) {
    return match(recorded.error)
      .returnType<BuildOutcome>()
      .with({ kind: "turn_settled" }, () => ({ kind: "turn_failed" }))
      .with({ kind: "no_stt" }, (noStt) => noStt)
      .exhaustive();
  }
  const { userMessageId, substitutedMessages } = recorded.value;

  const recordedContext = await deps.runInTx((tx) =>
    deps.agentStore.getTurnContext(tx, userMessageId),
  );
  const { history, summaryCutoff } = await loadTurnHistoryUnder(deps, {
    conversationId,
    turnRow: { kind: "message", id: userMessageId },
    summary: { kind: "latest" },
    // A re-run finds the context an earlier attempt stored, which the view
    // replaces: the row reads as the attempt that stored it read it.
    turnRowContext: "omitted",
  });
  if (history.turn === null) throw new Error("prepareTurn: the history named no turn row");
  const transcript = { history, turn: history.turn };

  const { frozen, turnModel, view, compacted, finalize } = await prepareTurnView(
    steps,
    steps.run,
    deps,
    {
      conversationId,
      runId: turn.executionKey,
      conversation,
      snapshot,
      batchSource: turn.batchSource,
      routing: turnRouting(
        turn.batchSource,
        inboundMessages.map((row) => row.id),
      ),
      voiceBundle,
      lastInboundContent: inboundMessages.at(-1)?.content ?? "",
      // A re-run keeps the decision the context an earlier attempt stored shows.
      recordedVoiceMode: recordedContext?.context.voiceMode ?? null,
      substitutedMessages,
      transcript,
      turnLogger,
    },
  );
  // Compaction swallows a failed count or resolution into truncation; the
  // turn fails with it instead, before it settles an epoch on that view.
  if (gate.fence.superseded()) return { kind: "superseded" };
  if (gate.failures.first() !== null) return { kind: "provider_failed" };
  const finalized = await finalize();

  const { storedCutoff } = compacted;
  const { storedSummary, epoch, storedContext } = await deps.runInTx(async (tx) => ({
    storedSummary:
      storedCutoff === null
        ? undefined
        : await deps.agentStore.getSummaryThrough(tx, conversationId, storedCutoff),
    epoch: await deps.agentStore.findSystemPromptSnapshot(
      tx,
      conversationId,
      finalized.epoch.openedBy,
    ),
    storedContext: await deps.agentStore.getTurnContext(tx, userMessageId),
  }));
  if (epoch === undefined) throw new Error("prepareTurn: the turn's epoch has no snapshot row");
  if (storedContext === undefined) {
    throw new Error("prepareTurn: the turn's user row has no stored turn context");
  }
  const { attachments, compaction, ...modelLimits } = turnModel.limits;
  if (attachments === undefined || compaction === undefined) {
    throw new Error(
      "prepareTurn: the turn's frozen limits carry no attachment or compaction policy",
    );
  }

  return {
    kind: "built",
    inputs: {
      snapshot,
      toolTable: frozen.systemPromptArgs.toolTable,
      // The stored context's, which an overlapping attempt may have decided.
      voiceMode: storedContext.context.voiceMode,
      coreMemoryScope: frozen.coreMemoryScope,
      limits: { ...modelLimits, attachments, compaction },
      lastTokens: compacted.lastTokens,
      pins: {
        compactionCutoff: storedCutoff ?? summaryCutoff,
        attachmentCutoff: view.cutoff.cutoff,
        prompt: { kind: "epoch", snapshotId: epoch.id },
        viewRewrite: viewRewriteOf({
          rewrite: compacted.rewrite,
          messageIds: history.messageIds,
          storedSummary: storedSummary?.summary ?? null,
        }),
      },
    },
    transcript: finalized.transcript,
    sentOriginals: R.unique(history.messages.flatMap(({ content }) => refOriginals(content))),
  };
}

/**
 * A turn none of whose rows is left before its user row, every one deleted
 * with its channel. `turn_failed` in both cases, writing the `rows_deleted`
 * Fail under the conversation's lock only while the turn is open at the
 * generation the build read with no user row, as admission's replay fails
 * it. A turn another attempt gave its user row since this one read it is
 * `superseded`, to build again over the rows.
 */
async function failEmptied(
  deps: BuildDeps,
  turn: Extract<Turn, { status: "open" }>,
): Promise<BuildOutcome> {
  const emptied = await deps.runInTx(async (tx) => {
    const locked = await deps.agentStore.lockConversationForTurn(tx, turn.conversationId);
    if (locked === undefined)
      throw new Error(`prepareTurn: no conversation ${turn.conversationId}`);
    const current = await deps.agentStore.getTurn(tx, turn.id);
    if (current?.status !== "open" || current.pauses !== turn.pauses) {
      return { kind: "settled" } as const;
    }
    if (current.userMessageId !== null) return { kind: "recorded" } as const;
    const written = await failEmptiedTurn(
      tx,
      { turnStore: deps.agentStore, owedEvents: deps.owedEvents },
      locked,
      current,
    );
    return { kind: "failed", ...written } as const;
  });
  return match(emptied)
    .returnType<BuildOutcome>()
    .with({ kind: "settled" }, () => ({ kind: "turn_failed" }))
    .with({ kind: "recorded" }, () => ({ kind: "superseded" }))
    .with({ kind: "failed" }, ({ recorded, refused }) => {
      if (refused.length > 0) {
        logger.error(
          { conversationId: turn.conversationId, refused },
          "prepareTurn: owed events refused",
        );
      }
      // After the commit; the relay's own period covers a lost wake.
      if (recorded > 0) void deps.relay.wake();
      return { kind: "turn_failed" };
    })
    .exhaustive();
}

/**
 * The turn's user row, written once: a turn that has one skips transcription
 * and arrival, and reads its batch without transcripts, which only the recall
 * query reads.
 */
async function recordUserRow(
  deps: BuildDeps,
  args: {
    turn: Extract<Turn, { status: "open" }>;
    inboundMessages: ReadonlyArray<InboundRow>;
    voiceBundle: VoiceBundle | undefined;
    snapshot: { profileId: string; model: string };
  },
): Promise<
  Result<
    { userMessageId: string; substitutedMessages: ReadonlyArray<SubstitutedInbound> },
    RecordTurnUserMessageError | { kind: "no_stt" }
  >
> {
  const { turn, inboundMessages } = args;
  if (turn.userMessageId !== null) {
    return ok({
      userMessageId: turn.userMessageId,
      substitutedMessages: substituteTranscripts(inboundMessages, []),
    });
  }
  const transcribed = await transcribeVoice(deps, {
    inboundMessages,
    voiceBundle: args.voiceBundle,
  });
  if (transcribed.isErr()) return err(transcribed.error);
  const substitutedMessages = substituteTranscripts(inboundMessages, transcribed.value);
  const written = await writeTurnUserRow(deps, {
    conversationId: turn.conversationId,
    snapshot: args.snapshot,
    turnId: turn.id,
    generation: turn.pauses,
    maxInboundId: batchCursors(inboundMessages).maxInboundId,
    substitutedMessages,
  });
  return written.map(({ userMessageId }) => ({ userMessageId, substitutedMessages }));
}
