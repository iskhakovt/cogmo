/**
 * Shared mock factories for unit tests.
 * Every store interface method is mocked — tests override what they need.
 */

import { type Inngest, StepError } from "inngest";
import { ok } from "neverthrow";
import type { Logger } from "pino";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { NormalizeArrivalDeps } from "../agent/attachments/normalize-arrival.js";
import type { FileWorkspace } from "../agent/files.js";
import type { HandleMessageDeps } from "../agent/handle-message.js";
import type { AgentLoopResult, StreamingLoopOutcome } from "../agent/loop.js";
import type { Service } from "../agent/service.js";
import type { AgentStore } from "../agent/store/index.js";
import type { Turn, TurnInboundRow, TurnStore } from "../agent/store/turns.js";
import type { ToolCallContext, ToolRegistry } from "../agent/tools.js";
import { openTranscript, type Transcript } from "../agent/transcript.js";
import { baseDigest, type PrefixViolationPolicy } from "../agent/transcript-head.js";
import type { CliIo } from "../cli/run.js";
import type { Transactor } from "../db/transactor.js";
import type { Durable, EventPublisher } from "../inngest/durable.js";
import type { LlmProvider } from "../llm/provider.js";
import { constantResolver, type LlmProviderResolver } from "../llm/resolver.js";
import type {
  ChatStreamFrame,
  ContentFrame,
  Message,
  ResponseMeta,
  StopReason,
  Usage,
} from "../llm/types.js";
import type { MemoryProvider } from "../memory/provider.js";
import type { SecretsStore } from "../secrets/store/index.js";
import type { DispatchGate } from "../skills/protocol.js";
import { type AttachmentStore, mediaTypeToExt } from "../transport/attachment-store.js";
import type { DeliveryHandle, DeliveryRouter } from "../transport/delivery-router.js";
import type {
  ReplyDeliveryRow,
  ReplyDeliveryStore,
  TransportStore,
} from "../transport/store/index.js";
import type { ChannelSessionReceive } from "../transport/store/schema.js";
import type { Transport } from "../transport/transport.js";
import type { Adapter, StreamHandle, StreamingAdapter } from "../transport/types.js";
import type { VoiceBundle, VoiceProviderResolver } from "../voice/resolver.js";
import type { SttProvider, TtsProvider } from "../voice/types.js";
import { expectDefined } from "./assertions.js";

/**
 * Sentinel transaction token for mock-based tests. Assertions on tx args
 * should use `expect.anything()` rather than match this value directly —
 * the sentinel only exists so the store-layer's runtime callback shape is
 * preserved (every store method takes `tx: Transaction` first; we hand it
 * an opaque placeholder when there's no real DB behind the test).
 *
 * See AGENTS.md → Store Pattern.
 */
export const FAKE_TX = { __mockTx: true } as never;

/**
 * Shared `Transactor` that invokes its callback with {@link FAKE_TX}.
 * Equivalent to inline `(cb) => cb({} as never)` but centralised so every
 * mock-based test imports the same sentinel.
 */
export const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

/** `created_at` of the turn row `mockAgentStore` finds: 08:14 UTC on a Friday. */
export const MOCK_MESSAGE_CREATED_AT = new Date("2026-09-25T08:14:00.000Z");

/** When `mockAgentStore`'s snapshot insert says the epoch opened. */
export const MOCK_SNAPSHOT_CREATED_AT = new Date("2026-09-25T08:14:01.000Z");

/** The head checks' policy in unit tests: an unexplained divergence fails the test. */
export const TEST_PREFIX_VIOLATION = "throw" satisfies PrefixViolationPolicy;

/** A turn in the state `status` names, for stubbing the turn store's reads. */
export function turnFixture(
  status: "open" | "completed" | "failed",
  over: { id?: string; executionKey?: string; userMessageId?: string | null } = {},
): Turn {
  const fields = {
    id: over.id ?? "turn-1",
    executionKey: over.executionKey ?? "inngest:run-1",
    conversationId: "conv-1",
    batchSource: "user" as const,
    inboundIds: ["inbound-1"],
    deferredIds: [],
    settlementWake: "none" as const,
    probedCooldownEpoch: null,
    userMessageId: over.userMessageId === undefined ? "msg-user-1" : over.userMessageId,
    pauses: 0,
    createdAt: new Date("2026-06-01T09:00:00.000Z"),
  };
  return match(status)
    .returnType<Turn>()
    .with("open", () => ({ ...fields, status: "open" }))
    .with("completed", () => ({
      ...fields,
      status: "completed",
      userMessageId: fields.userMessageId ?? "msg-user-1",
      replyMessageId: "msg-reply-1",
    }))
    .with("failed", () => ({ ...fields, status: "failed", failureKind: "internal" }))
    .exhaustive();
}

type TurnStoreDouble = Pick<
  TurnStore,
  | "getInboundBatching"
  | "findTurnByExecutionKey"
  | "getTurn"
  | "findOpenTurn"
  | "listPendingInbound"
  | "listInboundRows"
  | "admitTurn"
  | "setTurnUserMessage"
  | "completeTurn"
  | "failTurn"
>;

/**
 * A turn store over `rows`, the conversation's pending chat inbounds: Admit
 * claims them into one turn (`turn-1`), whose later reads and transitions
 * see it, so a run of `handle-message` admits, records and completes the
 * turn as it would against the database. Every execution key finds that
 * turn, so a second invocation replays the first one's run, as
 * `@inngest/test` re-runs a function under a fresh run id.
 * `recordedUserMessage` is the user row an earlier attempt recorded on the
 * turn, for a run whose `create-user-message` is memoized. A read of
 * `turn-1` before any admission finds the turn an earlier invocation
 * admitted over every row and recorded `msg-1` on, for a run whose
 * `load-inbound` is memoized.
 */
export function pendingInbound(
  rows: ReadonlyArray<TurnInboundRow>,
  opts: { recordedUserMessage?: string } = {},
): TurnStoreDouble {
  let turn: Turn | undefined;
  const settle = (next: Turn) => {
    turn = next;
    return { kind: "transitioned" as const, turn: next };
  };
  const admitted = (fields: {
    executionKey: string;
    conversationId: string;
    batchSource: Turn["batchSource"];
    inboundIds: ReadonlyArray<string>;
    deferredIds: ReadonlyArray<string>;
    probedCooldownEpoch: string | null;
    userMessageId: string | null;
  }): Turn => ({
    ...fields,
    id: "turn-1",
    inboundIds: [...fields.inboundIds],
    deferredIds: [...fields.deferredIds],
    settlementWake: "none",
    pauses: 0,
    createdAt: MOCK_MESSAGE_CREATED_AT,
    status: "open",
  });
  return {
    findTurnByExecutionKey: vi.fn(async () => turn),
    getTurn: vi.fn(async (_tx, id: string) => {
      if (turn === undefined && id === "turn-1" && rows[0] !== undefined) {
        turn = admitted({
          executionKey: "inngest:earlier",
          conversationId: "conv-1",
          batchSource: rows[0].source,
          inboundIds: rows.map((row) => row.id),
          deferredIds: [],
          probedCooldownEpoch: null,
          userMessageId: opts.recordedUserMessage ?? "msg-1",
        });
      }
      return turn?.id === id ? turn : undefined;
    }),
    getInboundBatching: vi.fn(async (_tx, id: string) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (row === undefined) return undefined;
      const claimed = turn?.inboundIds.includes(id) === true;
      return {
        batchStatus: claimed ? ("claimed" as const) : ("pending" as const),
        source: row.source,
      };
    }),
    findOpenTurn: vi.fn(async () => (turn?.status === "open" ? turn : undefined)),
    listPendingInbound: vi.fn(async () =>
      turn === undefined ? rows.map((row) => ({ id: row.id, source: row.source })) : [],
    ),
    listInboundRows: vi.fn(async (_tx, ids: ReadonlyArray<string>) =>
      rows.filter((row) => ids.includes(row.id)),
    ),
    admitTurn: vi.fn(async (_tx, locked, next) => {
      turn = admitted({
        ...next,
        conversationId: locked.conversationId,
        userMessageId: opts.recordedUserMessage ?? null,
      });
      return turn;
    }),
    setTurnUserMessage: vi.fn(async (_tx, id: string, userMessageId: string) => {
      if (turn?.id !== id) return { kind: "not_found" as const };
      if (turn.status !== "open" || turn.userMessageId !== null) {
        return { kind: "stale" as const, turn };
      }
      return settle({ ...turn, userMessageId });
    }),
    completeTurn: vi.fn(async (_tx, _locked, id: string, replyMessageId: string) => {
      if (turn?.id !== id) return { kind: "not_found" as const };
      if (turn.status !== "open") return { kind: "stale" as const, turn };
      return settle({
        ...turn,
        status: "completed",
        userMessageId: turn.userMessageId ?? "msg-1",
        replyMessageId,
        settlementWake: turn.deferredIds.length > 0 ? "owed" : "none",
      });
    }),
    failTurn: vi.fn(async (_tx, _locked, key: string, failureKind) => {
      if (turn?.executionKey !== key) return { kind: "not_found" as const };
      if (turn.status !== "open") return { kind: "stale" as const, turn };
      return settle({ ...turn, status: "failed", failureKind });
    }),
  };
}

export function mockAgentStore(overrides?: Partial<AgentStore>): AgentStore {
  return {
    createUser: vi.fn().mockResolvedValue({ id: "user-1" }),
    getFirstUser: vi.fn().mockResolvedValue({ id: "user-1" }),
    createConversation: vi.fn().mockResolvedValue({ id: "conv-1" }),
    getConversation: vi.fn().mockResolvedValue({
      id: "conv-1",
      userId: "user-1",
      profileId: "profile-1",
      isPrivate: true,
      cooldownState: null,
      voiceMode: null,
    }),
    writeCooldownState: vi.fn().mockResolvedValue(undefined),
    readCooldownAt: vi.fn().mockResolvedValue(undefined),
    clearCooldown: vi.fn().mockResolvedValue(undefined),
    setConversationVoiceMode: vi.fn().mockResolvedValue(undefined),
    getVoiceConfig: vi.fn().mockResolvedValue(undefined),
    upsertVoiceConfig: vi.fn().mockResolvedValue({ id: "voice-config-1" }),
    deleteVoiceConfig: vi.fn().mockResolvedValue(undefined),
    insertMessage: vi.fn().mockResolvedValue({ id: "msg-1" }),
    // The turn's row is the one the default history ends with, so a turn
    // finds its own message to lead with its turn context.
    findUserMessageByInbound: vi
      .fn()
      .mockResolvedValue({ id: "msg-1", createdAt: MOCK_MESSAGE_CREATED_AT }),
    findUserMessage: vi.fn().mockResolvedValue({ id: "msg-1", createdAt: MOCK_MESSAGE_CREATED_AT }),
    insertMessages: vi.fn().mockResolvedValue({ id: "msg-1" }),
    getLastAssistantMessage: vi.fn().mockResolvedValue(null),
    listConversationsAnsweredSince: vi.fn().mockResolvedValue([]),
    listMessages: vi
      .fn()
      .mockResolvedValue([{ id: "msg-1", role: "user", content: "hello", transcriptHead: null }]),
    getLatestSummary: vi.fn().mockResolvedValue(undefined),
    getSummaryThrough: vi.fn().mockResolvedValue(undefined),
    getTurnContext: vi.fn().mockResolvedValue(undefined),
    // Echoes the insert, as a first attempt does.
    insertOrRecoverTurnContext: vi.fn().mockImplementation(async (_tx, params) => params),
    listTurnContexts: vi.fn().mockResolvedValue([]),
    getLatestSystemPromptSnapshot: vi.fn().mockResolvedValue(undefined),
    findSystemPromptSnapshot: vi.fn().mockResolvedValue(undefined),
    getSystemPromptSnapshot: vi.fn().mockResolvedValue(undefined),
    // Echoes the insert as a first attempt stores it.
    insertOrRecoverSystemPromptSnapshot: vi.fn().mockImplementation(async (_tx, params) => ({
      kind: "new",
      row: { id: "snapshot-1", createdAt: MOCK_SNAPSHOT_CREATED_AT, ...params },
    })),
    insertOrRecoverSummary: vi.fn().mockResolvedValue({
      kind: "new",
      row: {
        id: "summary-1",
        conversationId: "conv-1",
        summary: "summary",
        throughMessageId: "msg-1",
        messagesSummarized: 2,
        model: "claude-haiku-4-5",
        source: "turn",
        createdAt: new Date(),
      },
    }),
    getHistoryAfter: vi.fn().mockResolvedValue([]),
    listTurnMessages: vi.fn().mockResolvedValue([]),
    listUserRowsAfter: vi.fn().mockResolvedValue([]),
    findAnsweredCursorBefore: vi.fn().mockResolvedValue(undefined),
    getProfile: vi.fn().mockResolvedValue({
      id: "profile-1",
      userId: null,
      name: "assistant",
      basePrompt: "test",
      model: "claude-sonnet-4-6",
      summarizationModel: null,
      extractionModel: null,
      autoRecall: "heuristic",
      voiceMode: "auto",
      toolSet: [],
      memoryScope: null,
      profileClass: null,
      streamChunkChars: 4000,
      streamEdits: true,
      codingAutoapproveMode: "off",
    }),
    getDefaultProfile: vi.fn().mockResolvedValue({ id: "profile-1" }),
    createProfile: vi.fn().mockResolvedValue(
      ok({
        id: "profile-1",
        userId: null,
        name: "assistant",
        basePrompt: "",
        model: "claude-sonnet-4-6",
        summarizationModel: null,
        extractionModel: null,
        autoRecall: "heuristic",
        voiceMode: "auto",
        toolSet: [],
        memoryScope: null,
        profileClass: null,
        streamChunkChars: 4000,
        streamEdits: true,
        codingAutoapproveMode: "off",
      }),
    ),
    insertOrRecoverProfile: vi.fn().mockResolvedValue({ kind: "new", id: "profile-1" }),
    getActiveRules: vi.fn().mockResolvedValue([]),
    getCoreMemoryBlocks: vi.fn().mockResolvedValue([]),
    getCoreMemoryUpdateTimes: vi.fn().mockResolvedValue([]),
    upsertCoreMemoryBlock: vi.fn().mockResolvedValue("created"),
    deleteCoreMemoryBlock: vi.fn().mockResolvedValue(false),
    listCoreMemoryKeys: vi.fn().mockResolvedValue([]),
    getLastMessageTime: vi.fn().mockResolvedValue(null),
    getLastTokens: vi.fn().mockResolvedValue(null),
    createProvider: vi.fn().mockResolvedValue(ok({ id: "provider-1" })),
    getProvider: vi.fn().mockResolvedValue(null),
    listProviders: vi.fn().mockResolvedValue([]),
    setProviderCacheDialect: vi.fn().mockResolvedValue(true),
    deleteProvider: vi.fn().mockResolvedValue(undefined),
    addModelProvider: vi.fn().mockResolvedValue(ok({ id: "mp-1" })),
    setModelProviderExtraBody: vi.fn().mockResolvedValue(true),
    listProvidersForModel: vi.fn().mockResolvedValue([]),
    getNextModelProviderPosition: vi.fn().mockResolvedValue(0),
    removeModelProvidersByProvider: vi.fn().mockResolvedValue(undefined),
    removeModelProvider: vi.fn().mockResolvedValue(undefined),
    listAllModels: vi.fn().mockResolvedValue([]),
    listAllModelProviders: vi.fn().mockResolvedValue([]),
    createImageProvider: vi.fn().mockResolvedValue(ok({ id: "image-provider-1" })),
    getImageProvider: vi.fn().mockResolvedValue(undefined),
    findImageProviderByName: vi.fn().mockResolvedValue(undefined),
    listImageProviders: vi.fn().mockResolvedValue([]),
    deleteImageProvider: vi.fn().mockResolvedValue(undefined),
    createImageModel: vi.fn().mockResolvedValue(ok({ id: "image-model-1" })),
    upsertImageModelsByName: vi.fn().mockResolvedValue(ok(0)),
    listImageModels: vi.fn().mockResolvedValue([]),
    listImageModelsWithProvider: vi.fn().mockResolvedValue([]),
    deleteImageModel: vi.fn().mockResolvedValue(undefined),
    listSubAgents: vi.fn().mockResolvedValue([]),
    createSubAgent: vi.fn().mockResolvedValue(ok({ id: "sub-agent-1" })),
    deleteSubAgent: vi.fn().mockResolvedValue({ deleted: true }),
    listProfileClasses: vi.fn().mockResolvedValue([]),
    createProfileClass: vi.fn().mockResolvedValue(
      ok({
        id: "class-1",
        userId: "user-1",
        name: "intimate",
        description: "test",
        restricted: false,
        createdAt: new Date("2026-04-16T12:00:00Z"),
      }),
    ),
    deleteProfileClass: vi.fn().mockResolvedValue(ok({ deleted: true })),
    setProfileClass: vi.fn().mockResolvedValue(ok(undefined)),
    setProfileClassRestricted: vi.fn().mockResolvedValue({ updated: true }),
    listCustomCompartments: vi.fn().mockResolvedValue([]),
    createCustomCompartment: vi.fn().mockResolvedValue(
      ok({
        id: "cc-1",
        userId: "user-1",
        name: "dnd",
        description: "test",
        createdAt: new Date("2026-05-09T12:00:00Z"),
      }),
    ),
    deleteCustomCompartment: vi.fn().mockResolvedValue({ deleted: true }),
    hasChannelDefaults: vi.fn().mockResolvedValue(false),
    insertSeedRule: vi.fn().mockResolvedValue({ id: "rule-1" }),
    getCorrections: vi.fn().mockResolvedValue([]),
    getInstructionRules: vi.fn().mockResolvedValue([]),
    hasInstructionRule: vi.fn().mockResolvedValue(false),
    upsertCorrection: vi.fn().mockResolvedValue({ kind: "reinforced", id: "rule-1" }),
    contradictLearningRule: vi.fn().mockResolvedValue("reset"),
    getMemoryRules: vi.fn().mockResolvedValue([]),
    countLiveLearnedRules: vi.fn().mockResolvedValue(0),
    replaceRules: vi.fn().mockResolvedValue(ok({ id: "rule-1" })),
    setInstructionRule: vi.fn().mockResolvedValue({
      kind: "new",
      id: "rule-1",
      createdAt: new Date("2026-05-09T12:00:00Z"),
    }),
    retireRulesByText: vi
      .fn()
      .mockResolvedValue({ retired: [], alreadyRetired: [], notRemovable: [] }),
    listRules: vi.fn().mockResolvedValue({ live: [], learning: [], retired: [] }),
    stagePendingMemory: vi.fn().mockResolvedValue({ id: "pending-1" }),
    bulkStagePendingMemories: vi.fn().mockResolvedValue(undefined),
    getPendingMemories: vi.fn().mockResolvedValue([]),
    countPendingMemories: vi.fn().mockResolvedValue(0),
    deletePendingMemories: vi.fn().mockResolvedValue(undefined),
    createScheduledTask: vi.fn().mockResolvedValue({
      id: "sched-1",
      userId: "user-1",
      profileId: "profile-1",
      kind: "recurring",
      cron: "0 9 * * *",
      timezone: "UTC",
      prompt: "test",
      nextRunAt: new Date(0),
      lastRunAt: null,
      enabled: true,
      lateness: { kind: "next_occurrence" },
      source: "agent",
      createdAt: new Date(0),
    }),
    getScheduledTask: vi.fn().mockResolvedValue(undefined),
    getScheduledTaskByIdempotencyKey: vi.fn().mockResolvedValue(undefined),
    createOrRecoverScheduledTask: vi.fn().mockResolvedValue({
      kind: "new",
      // Same shape as `createScheduledTask` above: the caller reads `id` and
      // `nextRunAt` straight off `.row`, so an empty object would hand a test
      // `undefined` for both without failing.
      row: { id: "sched-1", nextRunAt: new Date("2099-01-01T00:00:00Z") },
    }),
    listScheduledTasks: vi.fn().mockResolvedValue([]),
    countScheduledTasks: vi.fn().mockResolvedValue(0),
    lockDueScheduledTasks: vi.fn().mockResolvedValue([]),
    advanceScheduledTask: vi.fn().mockResolvedValue(undefined),
    lockScheduledTask: vi.fn().mockResolvedValue(undefined),
    setLastDispatchedFor: vi.fn().mockResolvedValue(undefined),
    disableScheduledTask: vi.fn().mockResolvedValue(undefined),
    enableScheduledTask: vi.fn().mockResolvedValue({ kind: "enabled" }),
    deleteScheduledTask: vi.fn().mockResolvedValue(undefined),
    insertOrRecoverFire: vi.fn().mockResolvedValue({
      kind: "inserted",
      fire: {
        id: "fire-1",
        taskId: "sched-1",
        scheduledFor: new Date("2099-01-01T00:00:00Z"),
        missedSlots: 0,
        expiresAt: null,
        createdAt: new Date("2099-01-01T00:00:00Z"),
        status: "owed",
      },
    }),
    findFire: vi.fn().mockResolvedValue(undefined),
    getFire: vi.fn().mockResolvedValue(undefined),
    claimFire: vi.fn().mockResolvedValue({ kind: "transitioned" }),
    skipFire: vi.fn().mockResolvedValue({ kind: "transitioned" }),
    expireOwedFires: vi.fn().mockResolvedValue(0),
    pruneResolvedFires: vi.fn().mockResolvedValue(0),
    oldestOwedFireAt: vi.fn().mockResolvedValue(null),
    inspectFires: vi.fn().mockResolvedValue({ owed: [], skipped: [] }),
    recordEvolutionEvent: vi.fn().mockResolvedValue({ id: "evo-1" }),
    listEvolutionEvents: vi.fn().mockResolvedValue([]),
    getEvolutionEvent: vi.fn().mockResolvedValue(undefined),
    listUndiscoveredTurns: vi.fn().mockResolvedValue([]),
    insertTurnObservations: vi.fn().mockResolvedValue(undefined),
    listOpenTurns: vi.fn().mockResolvedValue([]),
    getTurnObservation: vi.fn().mockResolvedValue(undefined),
    transitionPendingTurn: vi.fn().mockResolvedValue({ kind: "transitioned" }),
    recordTurnAttempt: vi.fn().mockResolvedValue({ kind: "transitioned" }),
    transitionExtractedTurn: vi.fn().mockResolvedValue({ kind: "transitioned" }),
    releaseHeldTurns: vi.fn().mockResolvedValue(0),
    listHeldExtractedTurns: vi.fn().mockResolvedValue([]),
    releaseHeldExtractedTurns: vi.fn().mockResolvedValue(0),
    insertOrReadCutover: vi.fn().mockResolvedValue({
      id: "cutover-1",
      status: "done",
      createdAt: new Date("2026-04-16T12:00:00Z"),
    }),
    completeCutover: vi.fn().mockResolvedValue({ kind: "transitioned" }),
    findCutoverStop: vi.fn().mockResolvedValue(null),
    lockConversationForTurn: vi.fn(async (_tx: unknown, conversationId: string) => ({
      conversationId,
      cooldownState: null,
      now: new Date("2026-09-25T08:14:00.000Z"),
    })),
    // One pending user row, which a wake admits into `turn-1`.
    ...pendingInbound([{ id: "inbound-1", content: "hello", source: "user" }]),
    hasWaitingInbound: vi.fn().mockResolvedValue(false),
    listNewestWaitingInbound: vi.fn().mockResolvedValue([]),
    deferToTurn: vi.fn().mockResolvedValue({ kind: "not_found" }),
    consumeSettlementWake: vi.fn().mockResolvedValue({ kind: "not_found" }),
    clearCooldownEpoch: vi.fn().mockResolvedValue(false),
    readTurnLiveness: vi.fn().mockResolvedValue({ openTurn: null, waiting: null }),
    insertOrRecoverTurnInputs: vi.fn(async (_tx, _turnId, inputs) => inputs),
    getTurnInputs: vi.fn().mockResolvedValue(undefined),
    getTurnIteration: vi.fn().mockResolvedValue(undefined),
    listTurnIterations: vi.fn().mockResolvedValue([]),
    claimIteration: vi.fn().mockResolvedValue({ kind: "not_found" }),
    recordIterationOutcome: vi.fn().mockResolvedValue({ kind: "not_found" }),
    completeIteration: vi.fn().mockResolvedValue({ kind: "not_found" }),
    insertCapIteration: vi.fn().mockResolvedValue({ kind: "not_found" }),
    setIterationApology: vi.fn().mockResolvedValue({ kind: "not_found" }),
    startToolCall: vi.fn().mockResolvedValue({ kind: "not_found" }),
    settleToolCall: vi.fn().mockResolvedValue({ kind: "not_found" }),
    closeFailedTurnRows: vi.fn().mockResolvedValue({ kind: "not_found" }),
    // --- Admin (Chunk 3) ---
    listProfiles: vi.fn().mockResolvedValue([]),
    getProfileOwner: vi.fn().mockResolvedValue(null),
    updateProfile: vi.fn().mockResolvedValue(
      ok({
        id: "profile-1",
        userId: null,
        name: "test",
        basePrompt: "",
        model: "claude-sonnet-4-6",
        summarizationModel: null,
        extractionModel: null,
        autoRecall: "heuristic",
        voiceMode: "auto",
        toolSet: [],
        memoryScope: null,
        profileClass: null,
        streamChunkChars: 4000,
        streamEdits: true,
        codingAutoapproveMode: "off",
      }),
    ),
    countProfileReferences: vi.fn().mockResolvedValue({ conversations: 0, messages: 0 }),
    deleteProfile: vi.fn().mockResolvedValue(ok(undefined)),
    listConversationsForUser: vi.fn().mockResolvedValue([]),
    findMostRecentConversationForUserProfile: vi.fn().mockResolvedValue(undefined),
    setConversationProfile: vi.fn().mockResolvedValue(undefined),
    setAlias: vi.fn().mockResolvedValue(ok(undefined)),
    findConversationByAlias: vi.fn().mockResolvedValue(null),
    getAliasForConversation: vi.fn().mockResolvedValue(null),
    getConversationStats: vi.fn().mockResolvedValue({
      createdAt: new Date("2026-04-16T12:00:00Z"),
      messageCount: 0,
      lastMessageAt: null,
    }),
    listDistinctUserSelectableModels: vi.fn().mockResolvedValue([]),
    isModelUserSelectable: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

/**
 * An in-memory `reply_deliveries` table behind the store's methods: inserts
 * number their rows `delivery-<n>`, owed rows list `text` first, and settles
 * honour `WHERE status = 'owed'`.
 */
export function fakeReplyDeliveries(): {
  store: ReplyDeliveryStore;
  rows: ReplyDeliveryRow[];
} {
  const rows: ReplyDeliveryRow[] = [];
  const store: ReplyDeliveryStore = {
    insertReplyDeliveries: vi.fn(async (_tx, { replyMessageId, ownerWorkflowId, deliveries }) => {
      for (const delivery of deliveries) {
        rows.push({
          id: `delivery-${rows.length + 1}`,
          replyMessageId,
          ownerWorkflowId,
          sessionId: delivery.sessionId,
          part: delivery.part,
          status: delivery.status,
          reason: "reason" in delivery ? delivery.reason : null,
        });
      }
    }),
    listOwedReplyDeliveries: vi.fn(async (_tx, replyMessageId) =>
      R.sortBy(
        rows.filter((row) => row.replyMessageId === replyMessageId && row.status === "owed"),
        (row) =>
          match(row.part)
            .with("text", () => 0)
            .with("voice", () => 1)
            .exhaustive(),
      ).map((row) => ({ ...row })),
    ),
    getReplyDelivery: vi.fn(async (_tx, id) => {
      const row = rows.find((candidate) => candidate.id === id);
      return row === undefined ? undefined : { ...row };
    }),
    settleReplyDelivery: vi.fn(async (_tx, id, to) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (row === undefined) return { kind: "not_found" as const };
      return match(row.status)
        .with("owed", () => {
          row.status = to.status;
          row.reason = "reason" in to ? to.reason : null;
          return { kind: "transitioned" as const };
        })
        .with(P.union("streamed", "delivered", "skipped", "failed"), (status) => ({
          kind: "stale" as const,
          status,
        }))
        .exhaustive();
    }),
  };
  return { store, rows };
}

export function mockTransportStore(overrides?: Partial<TransportStore>): TransportStore {
  return {
    ...fakeReplyDeliveries().store,
    getAllChannels: vi.fn().mockResolvedValue([]),
    getChannelByType: vi.fn().mockResolvedValue(null),
    getChannelIdentityMode: vi.fn().mockResolvedValue("fixed"),
    createChannel: vi.fn().mockResolvedValue({ id: "ch-1" }),
    insertOrRecoverFixedChannel: vi.fn().mockResolvedValue({ kind: "new", id: "ch-1" }),
    resolveSession: vi.fn().mockResolvedValue(null),
    closeSession: vi.fn().mockResolvedValue({ kind: "closed" }),
    closeActiveSession: vi.fn().mockResolvedValue({ kind: "closed", sessionId: "session-1" }),
    swapSession: vi.fn(
      (
        _tx: unknown,
        channelId: string,
        platformAddress: string,
        params: { conversationId: string; receive: ChannelSessionReceive },
      ) =>
        Promise.resolve({
          session: {
            id: "session-swapped",
            channelId,
            platformAddress,
            ...params,
            status: "active" as const,
          },
          closedIds: [],
        }),
    ),
    getSession: vi.fn().mockResolvedValue(null),
    lockSession: vi.fn().mockResolvedValue(null),
    persistInbound: vi.fn().mockResolvedValue({ id: "inbound-1" }),
    getNewestInboundId: vi.fn().mockResolvedValue(null),
    getActiveSessionsForConversation: vi.fn().mockResolvedValue([]),
    getActiveChannelTypes: vi.fn().mockResolvedValue([]),
    getVoiceMaxReplyChars: vi.fn().mockResolvedValue(null),
    getSourceSessions: vi.fn().mockResolvedValue([]),
    getReceiveAllSessions: vi.fn().mockResolvedValue([]),
    resolveUser: vi.fn().mockResolvedValue({ userId: "user-1" }),
    resolveIdentity: vi.fn().mockResolvedValue({ identityId: "identity-1", userId: "user-1" }),
    createWildcardIdentity: vi.fn().mockResolvedValue({ id: "identity-1" }),
    createIdentity: vi.fn().mockResolvedValue({ id: "identity-1" }),
    updateChannelCredentials: vi.fn().mockResolvedValue(undefined),
    removeChannel: vi.fn().mockResolvedValue(undefined),
    getChatDefaultProfile: vi.fn().mockResolvedValue(undefined),
    setChatDefaultProfile: vi.fn().mockResolvedValue(undefined),
    clearChatDefaultProfile: vi.fn().mockResolvedValue(undefined),
    findReachableChannelsForUserProfile: vi.fn().mockResolvedValue([]),
    findInboundByIdempotencyKey: vi.fn().mockResolvedValue(undefined),
    findKeyedUserInbound: vi.fn().mockResolvedValue(undefined),
    insertKeyedUserInbound: vi.fn().mockResolvedValue({ id: "inbound-1", inserted: true }),
    insertDirectClient: vi.fn().mockResolvedValue(ok({ id: "client-1" })),
    rotateDirectClientToken: vi.fn().mockResolvedValue(ok({ id: "client-1" })),
    revokeDirectClient: vi.fn().mockResolvedValue(ok({ id: "client-1" })),
    listDirectClients: vi.fn().mockResolvedValue([]),
    lockActiveDirectClient: vi.fn().mockResolvedValue(undefined),
    findActiveDirectClient: vi.fn().mockResolvedValue(undefined),
    findClientInbound: vi.fn().mockResolvedValue(undefined),
    findNewestTurnHolding: vi.fn().mockResolvedValue(undefined),
    findTurnReply: vi.fn().mockResolvedValue(undefined),
    peekPriorClosedConversation: vi.fn().mockResolvedValue(undefined),
    createBoundaryPending: vi.fn().mockResolvedValue({ id: "boundary-1" }),
    getBoundaryPendingByAddress: vi.fn().mockResolvedValue(undefined),
    getBoundaryPendingById: vi.fn().mockResolvedValue(undefined),
    appendBoundaryBuffer: vi.fn().mockResolvedValue(undefined),
    deleteBoundaryPending: vi.fn().mockResolvedValue(undefined),
    listExpiredBoundaryPending: vi.fn().mockResolvedValue([]),
    claimAttachmentDecode: vi.fn().mockResolvedValue({ kind: "claimed", attempt: 1 }),
    finishAttachmentDecode: vi.fn().mockResolvedValue({ kind: "finished" }),
    findFinishedAttachmentOriginal: vi.fn().mockResolvedValue(null),
    abandonAttachmentDecode: vi.fn().mockResolvedValue({ kind: "abandoned" }),
    rejectAttachmentOriginals: vi.fn().mockResolvedValue(0),
    listRejectedAttachmentOriginals: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

// Functions / Date / RegExp stay as leaves in DeepPartial so a test can
// override one method on a sub-namespace (`conversations`, `profiles`,
// etc.) without TypeScript trying to recurse into the function signature.
// biome-ignore lint/complexity/noBannedTypes: Function leaf type is intentional
type Leaf = Function | Date | RegExp;
export type DeepPartial<T> = T extends Leaf
  ? T
  : { [K in keyof T]?: T[K] extends Leaf ? T[K] : DeepPartial<T[K]> };

/**
 * Like `mockTransport` but deep-merges the override into each Transport
 * sub-namespace. Tests can pass `{ conversations: { list: vi.fn()... } }`
 * and pick up the default mocks for `getCurrent`, `summary`, etc.
 */
export function mockTransportDeep(overrides: DeepPartial<Transport> = {}): Transport {
  const base = mockTransport();
  return {
    ...base,
    ...overrides,
    senders: { ...base.senders, ...(overrides.senders ?? {}) },
    boundary: { ...base.boundary, ...(overrides.boundary ?? {}) },
    conversations: { ...base.conversations, ...(overrides.conversations ?? {}) },
    chats: { ...base.chats, ...(overrides.chats ?? {}) },
    profiles: { ...base.profiles, ...(overrides.profiles ?? {}) },
    profileClasses: { ...base.profileClasses, ...(overrides.profileClasses ?? {}) },
    compartments: { ...base.compartments, ...(overrides.compartments ?? {}) },
    models: { ...base.models, ...(overrides.models ?? {}) },
    repos: { ...base.repos, ...(overrides.repos ?? {}) },
    coding: { ...base.coding, ...(overrides.coding ?? {}) },
    skills: { ...base.skills, ...(overrides.skills ?? {}) },
    pipelines: { ...base.pipelines, ...(overrides.pipelines ?? {}) },
    scheduling: { ...base.scheduling, ...(overrides.scheduling ?? {}) },
    mcp: { ...base.mcp, ...(overrides.mcp ?? {}) },
    evolution: { ...base.evolution, ...(overrides.evolution ?? {}) },
  };
}

export function mockTransport(overrides?: Partial<Transport>): Transport {
  return {
    resolveSession: vi.fn().mockResolvedValue(null),
    senders: { admits: vi.fn().mockResolvedValue(true) },
    boundary: {
      peek: vi.fn().mockResolvedValue(null),
      findActive: vi.fn().mockResolvedValue(null),
      start: vi.fn().mockResolvedValue({ boundaryId: "boundary-1" }),
      append: vi.fn().mockResolvedValue(undefined),
      resolve: vi.fn().mockResolvedValue(
        ok({
          sessionId: "session-resolved",
          conversationId: "conv-resolved",
          drainedInboundCount: 0,
          platformAddress: "addr",
        }),
      ),
    },
    createConversation: vi.fn().mockResolvedValue(
      ok({
        id: "session-1",
        channelId: "ch-1",
        platformAddress: "addr",
        conversationId: "conv-1",
        status: "active",
        receive: "routed",
        profileName: "assistant",
      }),
    ),
    closeSession: vi.fn().mockResolvedValue({ kind: "closed" }),
    closeActiveSession: vi.fn().mockResolvedValue({ kind: "closed", sessionId: "session-1" }),
    acceptKeyed: vi
      .fn()
      .mockResolvedValue(
        ok({ inboundMessageId: "inbound-1", conversationId: "conv-1", replayed: false }),
      ),
    directStatus: vi.fn().mockResolvedValue(ok({ state: "pending" })),
    closeDirectSession: vi.fn().mockResolvedValue(ok({ closedSessionId: "session-1" })),
    resumeConversation: vi.fn().mockResolvedValue(
      ok({
        id: "session-resumed",
        channelId: "ch-1",
        platformAddress: "addr",
        conversationId: "conv-1",
        status: "active",
        receive: "routed",
      }),
    ),
    emit: vi.fn().mockResolvedValue(ok(undefined)),
    uploadAttachment: vi.fn().mockResolvedValue("inbound/test.jpg"),
    conversations: {
      create: vi.fn().mockResolvedValue(ok({ conversationId: "conv-1" })),
      list: vi.fn().mockResolvedValue(ok([])),
      getMessages: vi.fn().mockResolvedValue(ok([])),
      getCurrent: vi.fn().mockResolvedValue(ok(null)),
      summary: vi.fn().mockResolvedValue(ok(null)),
      setAlias: vi.fn().mockResolvedValue(ok(undefined)),
      setProfile: vi.fn().mockResolvedValue(ok(undefined)),
      repair: vi.fn().mockResolvedValue(ok({ wasCoolingDown: false })),
      compact: vi.fn().mockResolvedValue(
        ok({
          status: "compacted",
          messagesSummarized: 12,
          messagesKept: 6,
          model: "claude-haiku-4-5",
        }),
      ),
      setVoiceMode: vi.fn().mockResolvedValue(ok(undefined)),
    },
    chats: {
      getDefaultProfile: vi.fn().mockResolvedValue(ok(null)),
      setDefaultProfile: vi.fn().mockResolvedValue(ok(undefined)),
      clearDefaultProfile: vi.fn().mockResolvedValue(ok(undefined)),
    },
    profiles: {
      list: vi.fn().mockResolvedValue(ok([])),
      create: vi.fn().mockResolvedValue(
        ok({
          id: "profile-new",
          userId: "user-1",
          name: "test",
          basePrompt: "",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "heuristic",
          voiceMode: "auto",
          toolSet: [],
          memoryScope: null,
        }),
      ),
      update: vi.fn().mockResolvedValue(
        ok({
          id: "profile-1",
          userId: "user-1",
          name: "test",
          basePrompt: "",
          model: "claude-sonnet-4-6",
          summarizationModel: null,
          extractionModel: null,
          autoRecall: "heuristic",
          voiceMode: "auto",
          toolSet: [],
          memoryScope: null,
        }),
      ),
      delete: vi.fn().mockResolvedValue(ok(undefined)),
      setClass: vi.fn().mockResolvedValue(ok(undefined)),
    },
    profileClasses: {
      list: vi.fn().mockResolvedValue(ok([])),
      create: vi.fn().mockResolvedValue(
        ok({
          id: "class-1",
          userId: "user-1",
          name: "intimate",
          description: "test",
          restricted: false,
          createdAt: new Date("2026-04-16T12:00:00Z"),
        }),
      ),
      delete: vi.fn().mockResolvedValue(ok(undefined)),
      setRestricted: vi.fn().mockResolvedValue(ok({ overrideDeleted: false })),
    },
    compartments: {
      list: vi.fn().mockResolvedValue(ok([])),
      create: vi.fn().mockResolvedValue(
        ok({
          id: "cc-1",
          userId: "user-1",
          name: "dnd",
          description: "test",
          createdAt: new Date("2026-05-09T12:00:00Z"),
        }),
      ),
      delete: vi.fn().mockResolvedValue(ok(undefined)),
    },
    models: {
      list: vi.fn().mockResolvedValue([]),
    },
    repos: {
      list: vi.fn().mockResolvedValue(ok([])),
      add: vi.fn().mockResolvedValue(
        ok({
          id: "repo-1",
          name: "cogmo",
          localPath: "/repos/cogmo",
          defaultBranch: "main",
          remoteUrl: "git@github.com:user/cogmo.git",
          verifyCommand: "true",
        }),
      ),
      cloneAndAdd: vi.fn().mockResolvedValue(
        ok({
          id: "repo-1",
          name: "cogmo",
          localPath: "/repos/cogmo",
          defaultBranch: "main",
          remoteUrl: "git@github.com:user/cogmo.git",
          verifyCommand: "true",
        }),
      ),
      remove: vi.fn().mockResolvedValue(ok(undefined)),
    },
    coding: {
      approvePlan: vi.fn().mockResolvedValue(ok({ taskId: "t-1" })),
      cancelTask: vi.fn().mockResolvedValue(ok({ taskId: "t-1" })),
    },
    skills: {
      approveDeploy: vi
        .fn()
        .mockResolvedValue(ok({ pendingId: "p-1", skillName: "echo", gitSha: "abc1234" })),
      denyDeploy: vi.fn().mockResolvedValue(ok({ pendingId: "p-1" })),
      list: vi.fn().mockResolvedValue(ok([])),
      disable: vi.fn().mockResolvedValue(ok({ name: "echo" })),
      disableById: vi.fn().mockResolvedValue(ok({ name: "echo" })),
      mirrorStatus: vi.fn().mockResolvedValue(ok(null)),
      rollbackDeploy: vi.fn().mockResolvedValue(
        ok({
          kind: "restored",
          skillName: "echo",
          restoredGitSha: "a".repeat(40),
          gitSha: "b".repeat(40),
        }),
      ),
      enable: vi.fn().mockResolvedValue(ok({ name: "echo", alreadyEnabled: false })),
    },
    pipelines: {
      resolveGate: vi
        .fn()
        .mockResolvedValue(ok({ runId: "run-1", pipelineName: "issue-to-pr", stageId: "approve" })),
    },
    scheduling: {
      list: vi.fn().mockResolvedValue(ok([])),
      // Echo the id the caller passed instead of a hardcoded constant.
      // Matches the real contract (transport returns the id it just
      // acted on) and prevents silent test passes where a test
      // inadvertently exercises the default mock with a different id.
      disable: vi
        .fn()
        .mockImplementation((_handle: string, id: string) =>
          Promise.resolve(ok({ id, alreadyAtState: false })),
        ),
      enable: vi
        .fn()
        .mockImplementation((_handle: string, id: string) =>
          Promise.resolve(ok({ id, alreadyAtState: false })),
        ),
      delete: vi
        .fn()
        .mockImplementation((_handle: string, id: string) => Promise.resolve(ok({ id }))),
    },
    mcp: {
      toolBudget: vi.fn().mockReturnValue(25),
      addServer: vi.fn().mockResolvedValue(ok({ id: "mcp-1", name: "github" })),
      removeServer: vi.fn().mockResolvedValue(ok(undefined)),
      listServers: vi.fn().mockResolvedValue(ok([])),
      approveServer: vi.fn().mockResolvedValue(ok(undefined)),
      approveTool: vi.fn().mockResolvedValue(ok(undefined)),
      rejectTool: vi.fn().mockResolvedValue(ok(undefined)),
    },
    evolution: {
      listEvents: vi.fn().mockResolvedValue(ok([])),
      getEvent: vi.fn().mockResolvedValue(ok(null)),
      triggerReflection: vi.fn().mockResolvedValue(ok({ status: "no_session" })),
    },
    ...overrides,
  };
}

export function mockAdapter(overrides?: Partial<Adapter>): Adapter {
  return {
    deliver: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    liveness: () => null,
    ...overrides,
  };
}

/** A dispatch gate that lets every task be sent, recording each time it is asked. */
export function sendingGate() {
  return vi.fn<DispatchGate>(async () => ({ kind: "send" }));
}

/**
 * Auto-mocked stub of `Service["files"]`. Every method is a `vi.fn()`;
 * `read` resolves to `ok("")`, `write` and `edit` to `ok(undefined)` and
 * `list` to `[]` so callers that don't care about file behavior get
 * sensible defaults without enumerating each method. Adding a new method to the namespace doesn't require touching
 * tests that only need a passthrough stub. For per-method overrides,
 * call `files.read.mockResolvedValue(...)` after construction or pass
 * `overrides` to replace whole methods.
 */
export function mockFilesService(overrides?: Partial<Service["files"]>): Service["files"] {
  const files = mock<Service["files"]>();
  files.read.mockResolvedValue(ok(""));
  files.write.mockResolvedValue(ok(undefined));
  files.edit.mockResolvedValue(ok(undefined));
  files.list.mockResolvedValue([]);
  if (overrides) Object.assign(files, overrides);
  return files;
}

/** A workspace whose every namespace, per conversation or per run, is one mock files service. */
export function mockFileWorkspace(): FileWorkspace {
  const files = mockFilesService();
  return { forConversation: () => files, forRun: () => files };
}

/** A tool call's context: `idempotencyKey`, a signal nothing aborts, no turn. */
export function toolCallContext(
  idempotencyKey: string,
  overrides?: Partial<ToolCallContext>,
): ToolCallContext {
  return { idempotencyKey, signal: new AbortController().signal, turnId: null, ...overrides };
}

export function mockMemoryProvider(overrides?: Partial<MemoryProvider>): MemoryProvider {
  return {
    name: "mock",
    retain: vi.fn().mockResolvedValue(undefined),
    retainBatch: vi.fn().mockResolvedValue(undefined),
    recall: vi.fn().mockResolvedValue({ memories: [] }),
    reflect: vi.fn().mockResolvedValue({ answer: "" }),
    ...overrides,
  };
}

export function mockToolRegistry(): ToolRegistry {
  return {
    register: vi.fn(),
    get: vi.fn().mockReturnValue(undefined),
    definitions: vi.fn().mockReturnValue([]),
    snapshot: vi.fn().mockReturnValue([]),
  } as unknown as ToolRegistry;
}

/**
 * A `step` stand-in for driving an Inngest handler directly with
 * `invokeInngestFn`: every primitive the `Durable` port maps is a `vi.fn()`,
 * and `run` invokes its body inline. A handler passes it to `fromStepTools`
 * like the real `step`; an emit is a `run` step whose body sends through the
 * publisher.
 */
export interface MockStep {
  run: ReturnType<typeof vi.fn>;
  sleep: ReturnType<typeof vi.fn>;
  waitForEvent: ReturnType<typeof vi.fn>;
}

export function mockStep(): MockStep {
  return {
    run: vi.fn((_id: string, fn: () => unknown) => fn()),
    sleep: vi.fn(),
    waitForEvent: vi.fn().mockResolvedValue(null),
  };
}

/** Passthrough `Durable.run`: invokes the body inline and returns its result. */
export function makeStepRun(): Durable["run"] {
  return (_id, fn) => fn();
}

/** `makeStepRun`, recording each step id it runs, so a test can assert which steps a path took. */
export function recordingStepRun(): { ids: string[]; stepRun: Durable["run"] } {
  const ids: string[] = [];
  const stepRun: Durable["run"] = (id, fn) => {
    ids.push(id);
    return fn();
  };
  return { ids, stepRun };
}

/**
 * `Durable.sendEvent` that forwards each emission to `inngest.send` on the
 * supplied publisher, so an orchestrator test asserts on `send` calls.
 */
export function makeStepSendEvent(inngest: EventPublisher): Durable["sendEvent"] {
  return async (_id, events) => {
    await inngest.send(events);
  };
}

/** Discard-only `Durable.sendEvent`, for a test that doesn't assert on emits. */
export function nullStepSendEvent(): Durable["sendEvent"] {
  return async () => {};
}

/**
 * A hand-built `step` for driving a handler directly with `invokeInngestFn` /
 * `invokeInngestOnFailure`. `run` throws a `StepError` for `failingStep` —
 * what the SDK throws in the body for a step that exhausted its retries —
 * returns a memoized result by id, and otherwise runs the body inline and
 * memoizes its result, so a later invocation sharing this `step` replays it.
 *
 * `InngestTestEngine` can't stand in here: a memoized step that throws
 * doesn't reject in the body the way a permanently failed step does.
 */
export function directStep(memo: Record<string, unknown>, failingStep: string | null) {
  return {
    run: vi.fn(async (id: string, body: () => Promise<unknown>) => {
      if (id === failingStep) {
        throw new StepError(id, new Error(`step "${id}" failed after retries`));
      }
      if (id in memo) return memo[id];
      const result = await body();
      memo[id] = result;
      return result;
    }),
    sleep: vi.fn().mockResolvedValue(undefined),
    waitForEvent: vi.fn().mockResolvedValue(null),
  };
}

/**
 * Invoke the handler body of an Inngest function for unit testing.
 *
 * `inngest.createFunction(...)` returns an `InngestFunction` whose handler
 * is a `private readonly fn` field — the SDK exposes no public hook for
 * driving a handler in isolation. The single cast lives here so test call
 * sites stay free of `as any`; callers pick the context shape they need
 * via the `TCtx` generic.
 *
 * Pair with `invokeInngestOnFailure` for the `opts.onFailure` handler;
 * `opts` is public on `InngestFunction` so that one doesn't need a cast,
 * but the helper centralises the calling pattern symmetrically.
 */
export async function invokeInngestFn<TCtx>(inngestFn: object, ctx: TCtx): Promise<unknown> {
  const handle = inngestFn as { fn: (ctx: TCtx) => Promise<unknown> };
  return handle.fn(ctx);
}

/**
 * Invoke an Inngest function's `onFailure` handler directly. Mirrors the
 * shape Inngest itself passes — `{ event, error, step }` — but lets the
 * test author pick the context type so the assertion that follows can
 * narrow `event.data` to the real failure payload shape.
 */
export async function invokeInngestOnFailure<TCtx>(inngestFn: object, ctx: TCtx): Promise<unknown> {
  const handle = inngestFn as { opts: { onFailure?: (ctx: TCtx) => unknown } };
  const onFailure = handle.opts.onFailure;
  if (!onFailure) throw new Error("invokeInngestOnFailure: no onFailure handler defined");
  return onFailure(ctx);
}

export function mockProvider(overrides?: Partial<LlmProvider>): LlmProvider {
  return {
    name: "mock",
    chat: vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "mock response" }],
      stopReason: "end_turn",
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
    }),
    chatStream() {
      throw new Error("chatStream not implemented in mock");
    },
    countTokens: vi.fn().mockResolvedValue(100),
    attachmentLimits: vi.fn().mockReturnValue({ requestBytes: 32_000_000, images: 100 }),
    ...overrides,
  };
}

/**
 * An agent-loop result: an empty one-iteration turn that streamed nothing and
 * recorded no request heads, unless overridden.
 */
export function loopResult(overrides?: Partial<AgentLoopResult>): AgentLoopResult {
  return {
    text: "",
    messages: [],
    newMessages: [],
    usage: { inputTokens: 10, outputTokens: 5 },
    model: "mock-model",
    iterations: 1,
    streamed: { text: "", toolUseIds: [] },
    requests: {
      base: baseDigest("", []),
      historyLength: 0,
      sent: [],
      diverged: false,
      violatedAt: null,
    },
    ...overrides,
  };
}

/**
 * A transcript a loop test sends: `messages` under `system` and the
 * definitions of `tools`, the registry the loop dispatches on, opened on a
 * prefix of its own.
 */
export function testTranscript(args: {
  system: string;
  tools: ToolRegistry;
  messages: ReadonlyArray<Message>;
  log: Logger;
}): Transcript {
  return openTranscript(
    { system: args.system, tools: args.tools.definitions(), epoch: "opened" },
    { kind: "unchanged", messages: args.messages },
    args.log,
  );
}

/** A streaming loop that ran to {@link loopResult}'s result. */
export function finishedLoop(overrides?: Partial<AgentLoopResult>): StreamingLoopOutcome {
  return { kind: "finished", result: loopResult(overrides) };
}

/** The `done` frame a scripted provider stream ends with. */
export function doneFrame(stopReason: StopReason, usage: Usage): ChatStreamFrame {
  return { type: "done", meta: { stopReason, model: "mock-model", usage } };
}

/** A scripted provider stream: `frames`, then `done`. */
export async function* scriptedStream(
  frames: ReadonlyArray<ContentFrame>,
  done: ChatStreamFrame,
): AsyncGenerator<ChatStreamFrame> {
  yield* frames;
  yield done;
}

/** Read a provider stream to its end: its content frames, and the `done` frame's metadata. */
export async function drainFrames(
  stream: AsyncIterable<ChatStreamFrame>,
): Promise<{ frames: ContentFrame[]; meta: ResponseMeta }> {
  const frames: ContentFrame[] = [];
  let meta: ResponseMeta | undefined;
  for await (const frame of stream) {
    if (frame.type === "done") meta = frame.meta;
    else frames.push(frame);
  }
  return { frames, meta: expectDefined(meta, "done frame") };
}

/**
 * Convenience wrapper for `HandleMessageDeps.resolveProvider` /
 * `ObserverDeps.resolveProvider` injection. Two shapes:
 *
 * - `mockResolver()` / `mockResolver(provider)` — returns the same
 *   provider for **every** model. Fine for tests that don't differentiate
 *   by model. Reaching for this in a test that depends on per-model
 *   dispatch will silently pass against a wrong-routing implementation —
 *   use the map form below for those.
 * - `mockResolver(new Map([[model, provider], ...]))` — per-model
 *   dispatch. Throws on unknown models so a wrong `resolveProvider(model)`
 *   call surfaces as a test failure rather than a silent mismatch.
 */
export function mockResolver(
  arg?: LlmProvider | ReadonlyMap<string, LlmProvider>,
): LlmProviderResolver {
  if (isReadonlyMap(arg)) {
    return (model) => {
      const provider = arg.get(model);
      if (!provider) {
        return Promise.reject(new Error(`mockResolver: no provider configured for "${model}"`));
      }
      // Mock: no row override; the resolver layer falls through to LiteLLM
      // / default. Tests that need explicit limits should override at the
      // resolveLimits layer or use `constantResolver(provider, { ... })`.
      return Promise.resolve({
        provider,
        limits: { contextWindow: null, maxOutputTokens: null },
      });
    };
  }
  return constantResolver(arg ?? mockProvider());
}

// `ReadonlyMap` is a structural TS-only interface, so `instanceof Map`
// doesn't narrow `LlmProvider | ReadonlyMap<...>` directly. Wrap the
// runtime check in a type predicate that asserts the read-only view —
// callers keep their immutable contract, the implementation gets the
// narrowed type for free.
function isReadonlyMap<K, V>(x: unknown): x is ReadonlyMap<K, V> {
  return x instanceof Map;
}

export function mockStreamHandle(overrides?: Partial<StreamHandle>): StreamHandle {
  return {
    push: vi.fn().mockResolvedValue(ok(undefined)),
    finish: vi.fn().mockResolvedValue(ok(undefined)),
    abort: vi.fn().mockResolvedValue(ok(undefined)),
    sentMedia: vi.fn().mockReturnValue([]),
    ...overrides,
  };
}

export function mockStreamingAdapter(overrides?: Partial<StreamingAdapter>): StreamingAdapter {
  return {
    stop: vi.fn().mockResolvedValue(undefined),
    liveness: () => null,
    openStream: vi.fn().mockResolvedValue(mockStreamHandle()),
    ...overrides,
  };
}

export function mockDeliveryHandle(overrides?: Partial<DeliveryHandle>): DeliveryHandle {
  return {
    push: vi.fn().mockResolvedValue(ok(undefined)),
    finish: vi.fn().mockResolvedValue(ok(undefined)),
    abort: vi.fn().mockResolvedValue(ok(undefined)),
    streamCoverage: vi.fn().mockReturnValue([]),
    hasBatchTargets: vi.fn().mockReturnValue(true),
    deliverBatch: vi.fn().mockResolvedValue(undefined),
    deliverUnstreamed: vi.fn().mockResolvedValue(undefined),
    canDeliverVoice: vi.fn().mockReturnValue(false),
    ...overrides,
  };
}

export function mockDeliveryRouter(overrides?: Partial<DeliveryRouter>): DeliveryRouter {
  return {
    prepare: vi.fn().mockResolvedValue(mockDeliveryHandle()),
    prepareIteration: vi.fn().mockResolvedValue(
      ok({
        push: vi.fn().mockResolvedValue(ok(undefined)),
        seal: vi.fn().mockResolvedValue({ kind: "sealed" }),
      }),
    ),
    prepareAppend: vi
      .fn()
      .mockResolvedValue(ok({ push: vi.fn().mockResolvedValue(ok(undefined)) })),
    closeStream: vi.fn().mockResolvedValue({ sessions: [], sealed: [], appends: 0 }),
    notifyConversation: vi.fn().mockResolvedValue(undefined),
    resolveReplyTargets: vi.fn().mockResolvedValue([{ sessionId: "session-1", voice: false }]),
    sendToSession: vi.fn().mockResolvedValue(ok(undefined)),
    ...overrides,
  };
}

export function mockAttachmentStore(overrides?: Partial<AttachmentStore>): AttachmentStore {
  return {
    upload: vi.fn().mockResolvedValue("inbound/test.jpg"),
    put: vi.fn(
      async (stem: string, _data: Buffer, mediaType: string) =>
        `${stem}.${mediaTypeToExt(mediaType)}`,
    ),
    download: vi.fn().mockResolvedValue(Buffer.from([1, 2, 3])),
    read: vi.fn().mockResolvedValue(ok(Buffer.from([1, 2, 3]))),
    ...overrides,
  };
}

/**
 * Arrival's image steps without sharp: nothing is screened out, and every
 * image normalizes to a 1000 × 750 JPEG of 100,000 bytes.
 */
export function mockImages(): NormalizeArrivalDeps["images"] {
  return {
    screen: vi.fn(() => null),
    normalize: vi.fn(async () =>
      ok({
        data: Buffer.alloc(100_000),
        mediaType: "image/jpeg" as const,
        width: 1000,
        height: 750,
      }),
    ),
  };
}

/**
 * Build a `VoiceBundle` with mock TTS/STT providers. Pass pre-built mocks
 * via `tts` / `stt` to keep references for assertions, or omit and let the
 * factory create defaults that return canned values.
 */
export function mockVoiceBundle(opts?: {
  tts?: TtsProvider;
  stt?: SttProvider;
  voice?: string;
  ttsModel?: string;
  sttModel?: string;
}): VoiceBundle {
  return {
    tts: {
      provider: opts?.tts ?? {
        name: "openai",
        tts: vi.fn().mockResolvedValue({ audio: Buffer.from([]), mediaType: "audio/ogg" }),
      },
      voice: opts?.voice ?? "alloy",
      model: opts?.ttsModel ?? "gpt-4o-mini-tts",
    },
    stt: {
      provider: opts?.stt ?? {
        name: "openai",
        stt: vi.fn().mockResolvedValue({ text: "" }),
      },
      model: opts?.sttModel ?? "gpt-4o-mini-transcribe",
    },
  };
}

/** Trivial resolver for tests — always returns the supplied bundle (or undefined). */
export function mockVoiceResolver(bundle?: VoiceBundle): VoiceProviderResolver {
  return () => Promise.resolve(bundle);
}

export function mockSecretsStore(overrides?: Partial<SecretsStore>): SecretsStore {
  return {
    putSecret: vi.fn().mockResolvedValue({ id: "secret-1" }),
    getSecret: vi.fn().mockResolvedValue(null),
    getSecretById: vi.fn().mockResolvedValue(null),
    getSecretMeta: vi.fn().mockResolvedValue(null),
    listSecrets: vi.fn().mockResolvedValue([]),
    markValidated: vi.fn().mockResolvedValue(undefined),
    deleteSecret: vi.fn().mockResolvedValue(undefined),
    deleteAllSecrets: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

/**
 * Spy on Inngest's private `_send` method so an emit inside a function
 * under test, through a publisher that is the client, doesn't reach a real
 * Inngest dev server (which would burn ~2s per test on ECONNREFUSED retry).
 *
 * The cast is the minimum-overhead workaround:
 *   - `declare module "inngest"` augmentation fails — the SDK declares
 *     `_send` internally as private, TS rejects with "Duplicate
 *     identifier";
 *   - `vi.mock("../../inngest/client.js")` is heavy and brittle to
 *     SDK internals;
 *   - skipping the spy entirely hangs the function under test.
 *
 * Returns the MockInstance so callers can chain `.mockResolvedValue` /
 * `.toHaveBeenCalledWith` etc. The cast is contained here — call-sites
 * have no `as` of any kind.
 */
export function spyOnInngestSend(client: Inngest) {
  type InngestSendShape = { _send(args: unknown): Promise<{ ids: string[] }> };
  return vi.spyOn(client as unknown as InngestSendShape, "_send");
}

/** `_send` takes `{ payload, fn, … }`; `fn` carries the client, so only the payload is read. */
const InngestSendArgsSchema = z.object({
  payload: z.union([z.array(z.object({ name: z.string() })), z.object({ name: z.string() })]),
});

/** The names of every event a `spyOnInngestSend` spy saw, in order. */
export function emittedEventNames(spy: ReturnType<typeof spyOnInngestSend>): string[] {
  return spy.mock.calls.flatMap(([arg]) => {
    const { payload } = InngestSendArgsSchema.parse(arg);
    return (Array.isArray(payload) ? payload : [payload]).map((event) => event.name);
  });
}

/**
 * Inngest client stub for adapter-setup tests. Adapters touch two methods:
 * `createFunction` to collect their event listeners into `AdapterSetupResult.
 * functions` (tests exercise those handlers directly, not through the returned
 * function objects), and `send` for outbound delivery (the Direct adapter's
 * `deliver`/`sendVoice`). Both land as `vi.fn()`s on the proxy, so `send`
 * calls are assertable and `createFunction` records its `(opts, handler)` args.
 */
export function mockInngest(): Inngest {
  return mock<Inngest>();
}

/**
 * The turn context leading the turn's message in the `call`th agent-loop call
 * (negative counts from the end).
 */
export function turnContextSent(deps: HandleMessageDeps, call = 0): string {
  const params = expectDefined(
    vi.mocked(deps.runStreamingAgentLoop).mock.calls.at(call),
    `agent loop call ${call}`,
  )[0];
  const content = expectDefined(params.transcript.messages.at(-1), "turn message").content;
  const [first] = typeof content === "string" ? [] : content;
  if (first?.type !== "text") throw new Error("the turn's message has no leading text block");
  return first.text;
}

/** A `CliIo` that records every line, for asserting on a CLI's output. */
export function captureIo(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line) => out.push(line), err: (line) => err.push(line) }, out, err };
}
