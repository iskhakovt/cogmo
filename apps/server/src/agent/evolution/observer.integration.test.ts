/// <reference path="../../../test/vitest.d.ts" />
/**
 * Observer integration tests — exercise `runObserver` end-to-end against
 * real Postgres (testcontainer) with a routed stub LLM provider and a
 * recording memory provider. Boundary the test cares about is "Observer
 * makes the right DB writes/reads and asks the memory layer to retain the
 * right shape" — Hindsight's async extraction pipeline is orthogonal and
 * skipping it removes a fixture-record dependency. The real-PG part is
 * load-bearing: composite-FK enforcement on `profiles.profile_class`, the
 * pending_memories LEFT JOIN that derives `profileClass`, and real
 * transactions are exactly what unit-level mocks gloss over.
 *
 * Why a stub provider over llmock fixtures: the test verifies Observer's
 * plumbing — customs flow through to the prompt, `profile_class` lands on
 * emitted tags, pending_memories drain, the right rows clear. LLM
 * behavior is orthogonal; a canned-response stub keeps assertions tight
 * on Cogmo's logic and removes a fixture-record step from the test loop.
 */

import { randomUUID } from "node:crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../db/index.js";
import { anthropicAttachmentLimits } from "../../llm/attachment-limits.js";
import type { LlmProvider } from "../../llm/provider.js";
import type { ChatParams, ChatStreamFrame, LlmResponse } from "../../llm/types.js";
import type { MemoryProvider, RetainBatchItem } from "../../memory/provider.js";
import { expectDefined } from "../../test/assertions.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { createIsolatedUser } from "../../test/isolated-user.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { channelSessions, channels } from "../../transport/store/schema.js";
import { originOf } from "../memory-tags.js";
import { DrizzleAgentStore } from "../store/index.js";
import { originColumns } from "../store/memory-origin.js";
import {
  conversations,
  customCompartments,
  evolutionEvents,
  messages,
  pendingMemories,
  profileClasses,
  profiles,
  steeringRules,
  turnObservations,
  turnOrigins,
} from "../store/schema.js";
import { type ObserverRun, observerSteps, runObserver } from "./observer.js";
import { createObserverCalls, type ObserverDeps, observerLog } from "./observer-function.js";

let db: Database;
let pgClient: postgres.Sql;
let store: DrizzleAgentStore;
let transportStore: DrizzleTransportStore;
let userId: string;

beforeAll(async () => {
  const databaseUrl = fileDatabaseUrl();
  pgClient = postgres(databaseUrl);
  db = drizzle(pgClient);
  store = new DrizzleAgentStore();
  transportStore = new DrizzleTransportStore();
  // The cleanup and count assertions below are scoped by `user_id`. A real
  // row because `custom_compartments` and `pending_memories` carry an FK to
  // `users.id`.
  userId = await createIsolatedUser(db);
});

afterAll(async () => {
  await pgClient.end();
});

/** The one correction this file's stub extractor returns. */
const CHANNEL_SCOPED_RULE = "Zero markdown headings in chat replies";
/** Every rule text this file writes; cleanup deletes these and nothing else. */
const SUITE_RULES = [CHANNEL_SCOPED_RULE];

beforeEach(cleanupTestState);

// Clean DB state per-test so assertion counts don't drift. Order
// matters for FKs: channel_sessions → messages → steering_rules →
// conversations → test profiles → profile_classes. Channels are
// seeded with the file's database and outlive every test;
// channel_sessions are per-test and cleared here. Everything else is
// scoped to this file's own user, and test profiles additionally by
// name so seeded fixtures for that user stay put.
async function cleanupTestState(): Promise<void> {
  const testProfileIds = db
    .select({ id: profiles.id })
    .from(profiles)
    .where(and(eq(profiles.userId, userId), like(profiles.name, "it-profile-%")));
  const testConversationIds = db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.userId, userId), inArray(conversations.profileId, testProfileIds)));

  await db
    .delete(channelSessions)
    .where(inArray(channelSessions.conversationId, testConversationIds));
  await db.delete(messages).where(inArray(messages.conversationId, testConversationIds));
  // A learned rule has no owner column to scope by: `extract-corrections.ts`
  // writes `profileId: null`, so a correction applies to every profile. The
  // rule text is the only mark of this file's rows.
  await db
    .delete(steeringRules)
    .where(and(eq(steeringRules.source, "correction"), inArray(steeringRules.rule, SUITE_RULES)));
  await db.delete(turnOrigins).where(inArray(turnOrigins.conversationId, testConversationIds));
  // Drop audit and turn rows before conversations — their FKs to
  // conversations are `no action`, so a stale row would block deletion of
  // its parent conversation below.
  await db.delete(evolutionEvents).where(eq(evolutionEvents.userId, userId));
  await db
    .delete(turnObservations)
    .where(inArray(turnObservations.conversationId, testConversationIds));
  await db
    .delete(conversations)
    .where(and(eq(conversations.userId, userId), inArray(conversations.profileId, testProfileIds)));
  await db
    .delete(profiles)
    .where(and(eq(profiles.userId, userId), like(profiles.name, "it-profile-%")));
  await db.delete(profileClasses).where(eq(profileClasses.userId, userId));
  await db.delete(customCompartments).where(eq(customCompartments.userId, userId));
  await db.delete(pendingMemories).where(eq(pendingMemories.userId, userId));
}

// --- Test helpers ---

/** One fire over the steps as direct calls, a failure reaching the caller. */
function fire(
  event: { data: { conversationId: string } },
  deps: ObserverDeps,
  run: Omit<ObserverRun, "conversationId" | "chain">,
): ReturnType<typeof runObserver> {
  const steps = observerSteps(createObserverCalls(deps), (_step, err) => {
    throw err;
  });
  return runObserver(
    { conversationId: event.data.conversationId, chain: 0, ...run },
    steps,
    async () => {},
    observerLog,
  );
}

// Pass through to `db.transaction`, which yields the Drizzle Transaction type the
// store methods expect.
const fakeRunInTx: import("../../db/index.js").Transactor = (cb) => db.transaction((tx) => cb(tx));

/**
 * Open an active session on the seeded channel of the given type, linking
 * it to the conversation. Used to drive the Observer's
 * `getActiveChannelTypes` step under real PG. Channels are seeded once by
 * `test/integration-setup.ts` (Telegram, Direct) and queried here by type
 * — same pattern `pipeline.integration.test.ts` uses.
 */
async function openActiveChannelSession(
  conversationId: string,
  channelType: string,
): Promise<void> {
  const [channel] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.type, channelType))
    .limit(1);
  const channelId = expectDefined(
    channel,
    `seeded ${channelType} channel — make sure test/integration-setup.ts seeds it`,
  ).id;
  await db.insert(channelSessions).values({
    channelId,
    platformAddress: `addr-${channelType}-${conversationId.slice(0, 8)}`,
    conversationId,
    status: "active",
    receive: "all",
  });
}

/**
 * Seed a profile + conversation + N messages, returning the conversation
 * id. The default profile carries no `profile_class` and unrestricted
 * `memoryScope` so observer paths exercise the most permissive shape;
 * tests override per-case.
 */
async function seedConversation(opts: {
  messageCount: number;
  profileClass?: string;
}): Promise<{ conversationId: string; profileId: string }> {
  const insertedProfile = await db
    .insert(profiles)
    .values({
      userId,
      name: `it-profile-${Date.now()}`,
      basePrompt: "test profile",
      model: "claude-sonnet-4-6",
      toolSet: [],
      ...(opts.profileClass !== undefined && { profileClass: opts.profileClass }),
    })
    .returning({ id: profiles.id });
  const profileId = expectDefined(insertedProfile[0], "inserted profile row").id;

  const insertedConversation = await db
    .insert(conversations)
    .values({ userId, profileId, isPrivate: true })
    .returning({ id: conversations.id });
  const conversationId = expectDefined(insertedConversation[0], "inserted conversation row").id;

  // Alternate user / assistant rows so transcript shape is realistic, each
  // pair one turn on a cursor of its own.
  const cursors = Array.from({ length: Math.ceil(opts.messageCount / 2) }, () => randomUUID());
  const rows = Array.from({ length: opts.messageCount }, (_, i) => ({
    conversationId,
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    content: `message ${i}`,
    profileId,
    model: "claude-sonnet-4-6",
    lastInboundMessageId: expectDefined(cursors[Math.floor(i / 2)], "turn cursor"),
    outputTokens: -1,
  }));
  if (rows.length > 0) {
    await db.insert(messages).values(rows);
    await db.insert(turnOrigins).values(
      cursors.map((turnCursor) => ({
        conversationId,
        turnCursor,
        ...originColumns(originOf(opts.profileClass ?? null)),
      })),
    );
  }
  return { conversationId, profileId };
}

/**
 * Routed stub LLM provider — inspects the system prompt and routes to one
 * of three canned response producers (corrections / extraction /
 * pending-classification). Exposed `calls` records every invocation so
 * tests can assert on which prompts ran and what they contained.
 */
interface StubProviderHandle {
  provider: LlmProvider;
  calls: Array<{ system: string; userMessage: string }>;
}

function buildStubProvider(opts: {
  extractionMemories?: Array<{
    fact: string;
    network: string;
    compartment: string;
    trust: string;
    context?: string;
  }>;
  pendingClassification?: { network: string; compartment: string; trust: string };
}): StubProviderHandle {
  const calls: Array<{ system: string; userMessage: string }> = [];

  const provider: LlmProvider = {
    name: "stub",
    async chat(params: ChatParams): Promise<LlmResponse> {
      const userMessage = params.messages
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .join("\n");
      calls.push({ system: params.system ?? "", userMessage });

      let payload: unknown;
      const sys = params.system ?? "";
      if (sys.includes("memory extraction engine")) {
        // Every fact quotes the first turn, so only that turn's extraction keeps it.
        payload = {
          memories: (opts.extractionMemories ?? []).map((m) => ({ evidence: "message 0", ...m })),
        };
      } else if (sys.includes("classifying a single fact")) {
        payload = opts.pendingClassification ?? {
          network: "world",
          compartment: "personal",
          trust: "first-party",
        };
      } else if (sys.includes("behavioral correction extractor")) {
        payload = { corrections: [] };
      } else {
        throw new Error(
          `stub provider: no canned response for system prompt starting "${sys.slice(0, 80)}"`,
        );
      }

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        stopReason: "end_turn",
        model: params.model,
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
    chatStream(_params: ChatParams): AsyncIterable<ChatStreamFrame> {
      throw new Error("stub provider: chatStream not used in observer tests");
    },
    async countTokens(): Promise<number> {
      return 0;
    },
    attachmentLimits: anthropicAttachmentLimits,
  };

  return { provider, calls };
}

/**
 * Recording memory mock — captures every `retainBatch` call so assertions
 * can run on the exact items Observer emits. Unused methods throw so a
 * test that drifts onto another path fails loud rather than silently
 * passing. The boundary the test asserts on is "Observer asks the
 * memory layer to retain these specific items"; Hindsight's pipeline
 * is covered separately in `memory.integration.test.ts`.
 */
interface RecordingMemoryHandle {
  memory: Pick<MemoryProvider, "retainBatch">;
  calls: Array<{ bankId: string; items: ReadonlyArray<RetainBatchItem> }>;
}

function buildRecordingMemory(): RecordingMemoryHandle {
  const calls: RecordingMemoryHandle["calls"] = [];
  return {
    calls,
    memory: {
      retainBatch: vi.fn(async (bankId: string, items: ReadonlyArray<RetainBatchItem>) => {
        calls.push({ bankId, items });
      }),
    },
  };
}

// --- Tests ---

describe("runObserver — real PG + recording memory mock", () => {
  it("skips with conversation_not_found when the conversation row doesn't exist", async () => {
    const stub = buildStubProvider({});
    const recorder = buildRecordingMemory();
    const result = await fire(
      { data: { conversationId: "00000000-0000-0000-0000-000000000000" } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );
    expect(result).toEqual({ status: "skipped", reason: "conversation_not_found" });
    expect(stub.calls).toHaveLength(0);
    expect(recorder.calls).toHaveLength(0);
  });

  // The `profile_not_found` early-return in `runObserver` is defensive code:
  // `conversations.profile_id` carries an FK to `profiles.id`, so the only
  // way `getProfile` can return undefined is via an FK-bypassing manual
  // SQL operation. Reproducing that condition here would require dropping
  // the FK temporarily — more cost than value. The path is unit-testable
  // by stubbing `agentStore.getProfile`; the integration tier doesn't add
  // signal beyond what unit coverage gives.

  it("returns nothing_new and writes no row when no turn is answered and nothing is staged", async () => {
    const { conversationId } = await seedConversation({ messageCount: 1 });
    const stub = buildStubProvider({});
    const recorder = buildRecordingMemory();
    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );
    expect(result).toEqual({ status: "skipped", reason: "nothing_new" });
    expect(stub.calls).toHaveLength(0);
    expect(recorder.calls).toHaveLength(0);
    expect(await fakeRunInTx((tx) => store.listEvolutionEvents(tx, userId))).toEqual([]);
  });

  it("observes a conversation's first turn", async () => {
    const { conversationId } = await seedConversation({ messageCount: 2 });
    const stub = buildStubProvider({
      extractionMemories: [
        { fact: "uses Linux", network: "bank", compartment: "technical", trust: "first-party" },
      ],
    });
    const recorder = buildRecordingMemory();
    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );
    expect(result).toMatchObject({ status: "processed", memories: { extracted: 1 } });
    expect(recorder.calls.flatMap((c) => c.items.map((i) => i.content))).toEqual(["uses Linux"]);
  });

  it("happy path: extracts memories with full network/compartment/trust tags via retainBatch", async () => {
    const { conversationId } = await seedConversation({ messageCount: 4 });
    const stub = buildStubProvider({
      extractionMemories: [
        {
          fact: "homelab IP is 10.0.10.10",
          network: "world",
          compartment: "technical",
          trust: "first-party",
        },
      ],
    });
    const recorder = buildRecordingMemory();

    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );

    if (result.status !== "processed") throw new Error(`expected processed, got ${result.status}`);
    expect(result.memories.extracted).toBe(1);

    expect(recorder.calls).toHaveLength(1);
    const call = recorder.calls[0];
    expect(call?.bankId).toBe(userId);
    expect(call?.items).toHaveLength(1);
    expect(call?.items[0]?.tags).toEqual([
      "network:world",
      "compartment:technical",
      "trust:first-party",
      "origin:unclassed",
    ]);
    expect(call?.items[0]?.metadata).toEqual({ source: "conversation" });
    expect(call?.items[0]?.documentId).toMatch(/^observer:turn:[0-9a-f-]{36}:0$/);

    // Audit row: every processed fire writes exactly one row, the result's
    // `eventId` matches it, and the payload mirrors the in-memory result
    // (Zod-validated round-trip through JSONB).
    const events = await fakeRunInTx((tx) => store.listEvolutionEvents(tx, userId));
    expect(events).toHaveLength(1);
    const row = events[0];
    if (!row) throw new Error("expected one evolution_events row");
    expect(row.id).toBe(result.eventId);
    expect(row.triggeredBy).toBe("idle");
    expect(row.conversationId).toBe(conversationId);
    expect(row.payload.memories.extracted).toBe(1);
    expect(row.payload.messageCount).toBe(4);
  });

  it("persists triggered_by='manual' when invoked through triggerReflection", async () => {
    // Imported here (not at top) so the trigger-reflection test doesn't
    // pollute other tests' imports — it's the only consumer of this
    // wrapper in the integration tier.
    const { triggerReflection } = await import("./trigger-reflection.js");
    const { conversationId } = await seedConversation({ messageCount: 4 });
    const stub = buildStubProvider({
      extractionMemories: [
        {
          fact: "user prefers metric units",
          network: "bank",
          compartment: "personal",
          trust: "first-party",
        },
      ],
    });
    const recorder = buildRecordingMemory();
    const result = await triggerReflection(conversationId, {
      publisher: { send: vi.fn() },
      runInTx: fakeRunInTx,
      agentStore: store,
      transportStore,
      timezone: "Europe/London",
      resolveProvider: () =>
        Promise.resolve({
          provider: stub.provider,
          limits: { contextWindow: null, maxOutputTokens: null },
        }),
      memory: recorder.memory,
    });
    if (result.status !== "processed") throw new Error(`expected processed, got ${result.status}`);
    const events = await fakeRunInTx((tx) => store.listEvolutionEvents(tx, userId));
    expect(events).toHaveLength(1);
    expect(events[0]?.triggeredBy).toBe("manual");
  });

  it("stamps profile_class:<class> on every emitted memory when the profile is classed", async () => {
    // Real PG validates the composite FK (user_id, profile_class) →
    // profile_classes(user_id, name) here — the seeded conversation
    // can only carry profileClass: "intimate" if the class is
    // pre-registered. This test covers both the FK happy path AND the
    // tag-emission contract.
    await pgClient.unsafe(
      `INSERT INTO profile_classes (user_id, name, description) VALUES ($1, $2, $3)`,
      [userId, "intimate", "for emotional topics"],
    );

    const { conversationId } = await seedConversation({
      messageCount: 4,
      profileClass: "intimate",
    });

    const stub = buildStubProvider({
      extractionMemories: [
        {
          fact: "wife's birthday is March 15",
          network: "bank",
          compartment: "personal",
          trust: "first-party",
        },
      ],
    });
    const recorder = buildRecordingMemory();

    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );

    if (result.status !== "processed") throw new Error("expected processed");
    expect(recorder.calls[0]?.items[0]?.tags).toContain("profile_class:intimate");
  });

  it("templates custom_compartments into the extraction prompt and tags emitted memories with the custom value", async () => {
    await pgClient.unsafe(
      `INSERT INTO custom_compartments (user_id, name, description) VALUES ($1, $2, $3)`,
      [userId, "dnd", "tabletop campaign notes"],
    );

    const { conversationId } = await seedConversation({ messageCount: 4 });
    const stub = buildStubProvider({
      extractionMemories: [
        {
          fact: "campaign uses Stars Without Number rules",
          network: "world",
          compartment: "dnd",
          trust: "first-party",
        },
      ],
    });
    const recorder = buildRecordingMemory();

    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );

    if (result.status !== "processed") throw new Error("expected processed");
    // Prompt threading: the extraction system prompt should contain
    // both the custom name and its description, lifted verbatim from
    // the registry — the memories step's compartment read plus the
    // `buildCompartmentDefinitions` builder must be wired together
    // for the LLM to ever see the custom bucket.
    const extractionCall = stub.calls.find((c) => c.system.includes("memory extraction engine"));
    expect(extractionCall).toBeDefined();
    expect(extractionCall?.system).toContain("**dnd**: tabletop campaign notes");

    expect(recorder.calls[0]?.items[0]?.tags).toContain("compartment:dnd");
  });

  it("templates custom_compartments into the pending-classification prompt too", async () => {
    // Phase 3 must template customs into the SAME prompt-builder so a
    // pending row classified as `dnd` is accepted (the strict schema
    // `[...CORE, ...customs]` enforces this). Without it, the row
    // would be classified successfully against the loose schema but
    // the classifier wouldn't know `dnd` was an option.
    await pgClient.unsafe(
      `INSERT INTO custom_compartments (user_id, name, description) VALUES ($1, $2, $3)`,
      [userId, "dnd", "tabletop campaign notes"],
    );
    const { conversationId, profileId } = await seedConversation({ messageCount: 4 });
    await fakeRunInTx((tx) =>
      store.stagePendingMemory(tx, {
        userId,
        profileId: profileId,
        origin: { kind: "unclassed" },
        content: "campaign uses Stars Without Number",
        source: "live_retain",
      }),
    );

    const stub = buildStubProvider({
      pendingClassification: { network: "world", compartment: "dnd", trust: "first-party" },
    });
    const recorder = buildRecordingMemory();

    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );

    if (result.status !== "processed") throw new Error("expected processed");
    const classifierCall = stub.calls.find((c) => c.system.includes("classifying a single fact"));
    expect(classifierCall?.system).toContain("**dnd**: tabletop campaign notes");
    expect(result.drained.drained).toBe(1);
  });

  it("drains pending_memories: retains via memory.retainBatch with source=live_retain and clears the staged rows", async () => {
    const { conversationId, profileId } = await seedConversation({ messageCount: 4 });
    // The row `memory_retain` stages.
    await fakeRunInTx((tx) =>
      store.stagePendingMemory(tx, {
        userId,
        profileId: profileId,
        origin: { kind: "unclassed" },
        content: "user prefers tabs over spaces",
        source: "live_retain",
      }),
    );

    const stub = buildStubProvider({
      extractionMemories: [], // no transcript-extracted facts
      pendingClassification: { network: "bank", compartment: "personal", trust: "first-party" },
    });
    const recorder = buildRecordingMemory();

    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );

    if (result.status !== "processed") throw new Error("expected processed");
    expect(result.drained.drained).toBe(1);
    expect(result.drained.byNetwork).toEqual({ bank: 1 });

    // The turns hold no facts, so the drain's is the one retain.
    expect(recorder.calls).toHaveLength(1);
    const drainCall = recorder.calls.find((c) => c.items.length > 0);
    expect(drainCall?.items[0]?.metadata).toEqual({ source: "live_retain" });
    expect(drainCall?.items[0]?.tags).toEqual([
      "network:bank",
      "compartment:personal",
      "trust:first-party",
      "origin:unclassed",
    ]);

    // pending_memories cleared — Real-PG load-bearing assertion: the
    // delete inside Observer's transaction actually committed.
    const remaining = await pgClient.unsafe<Array<{ count: string }>>(
      `SELECT count(*)::text as count FROM pending_memories WHERE user_id = $1`,
      [userId],
    );
    expect(remaining[0]?.count).toBe("0");
  });

  it("drains a skill's staged row with source=skill and the skill's name in metadata", async () => {
    const { conversationId, profileId } = await seedConversation({ messageCount: 4 });
    // The shape a skill's `ctx.memory.remember` stages.
    await fakeRunInTx((tx) =>
      store.stagePendingMemory(tx, {
        userId,
        profileId: profileId,
        origin: { kind: "unclassed" },
        content: "the build is green",
        source: "skill",
        skillName: "ci_watch",
      }),
    );

    const stub = buildStubProvider({ extractionMemories: [] });
    const recorder = buildRecordingMemory();

    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );

    if (result.status !== "processed") throw new Error("expected processed");
    expect(result.drained.drained).toBe(1);
    const drainCall = recorder.calls.find((c) => c.items.length > 0);
    expect(drainCall?.items[0]?.metadata).toEqual({ source: "skill", skill: "ci_watch" });
  });

  it("staged-row class lineage flows through: a row staged by a classed profile retains profile_class:<class>", async () => {
    // Speaker-isolation invariant under multi-profile drains. The
    // pending row is staged by profile-A (classed `intimate`); the
    // Observer fire is on a conversation under profile-B (unclassed).
    // The retained row must carry `profile_class:intimate`, not
    // profile-B's (null) class: the origin recorded with the row.
    await pgClient.unsafe(
      `INSERT INTO profile_classes (user_id, name, description) VALUES ($1, $2, $3)`,
      [userId, "intimate", "for emotional topics"],
    );
    // Profile-A: classed `intimate`, will stage the pending row.
    const insertedProfileA = await db
      .insert(profiles)
      .values({
        userId,
        name: `it-profile-A-${Date.now()}`,
        basePrompt: "intimate profile",
        model: "claude-sonnet-4-6",
        toolSet: [],
        profileClass: "intimate",
      })
      .returning({ id: profiles.id });
    const profileAId = expectDefined(insertedProfileA[0], "inserted profile-A row").id;
    // Profile-B: unclassed, hosts the conversation that fires the Observer.
    const { conversationId } = await seedConversation({ messageCount: 4 });
    // Stage the pending row under profile-A's lineage.
    await fakeRunInTx((tx) =>
      store.stagePendingMemory(tx, {
        userId,
        profileId: profileAId,
        origin: { kind: "class", name: "intimate" },
        content: "wife's birthday is March 15",
        source: "live_retain",
      }),
    );

    const stub = buildStubProvider({
      pendingClassification: { network: "bank", compartment: "personal", trust: "first-party" },
    });
    const recorder = buildRecordingMemory();

    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({
            provider: stub.provider,
            limits: { contextWindow: null, maxOutputTokens: null },
          }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );

    if (result.status !== "processed") throw new Error("expected processed");
    const drainCall = recorder.calls.find((c) => c.items.length > 0);
    expect(drainCall?.items[0]?.tags).toContain("profile_class:intimate");
  });

  it("classifier failure on a staged row leaves it in pending_memories — partial-failure recovery", async () => {
    const { conversationId, profileId } = await seedConversation({ messageCount: 4 });
    await fakeRunInTx((tx) =>
      store.stagePendingMemory(tx, {
        userId,
        profileId: profileId,
        origin: { kind: "unclassed" },
        content: "this row will not classify",
        source: "live_retain",
      }),
    );

    // Stub provider rejects the classifier prompt — simulates an LLM
    // outage or a stale fixture during the structured-output retry
    // loop. classifyOne should swallow per-row, leaving the pending
    // row for the next drain attempt.
    const provider: LlmProvider = {
      name: "stub",
      async chat(params: ChatParams): Promise<LlmResponse> {
        const sys = params.system ?? "";
        if (sys.includes("classifying a single fact")) {
          throw new Error("classifier outage");
        }
        if (sys.includes("memory extraction engine")) {
          return {
            content: [{ type: "text", text: JSON.stringify({ memories: [] }) }],
            stopReason: "end_turn",
            model: params.model,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        }
        if (sys.includes("behavioral correction extractor")) {
          return {
            content: [{ type: "text", text: JSON.stringify({ corrections: [] }) }],
            stopReason: "end_turn",
            model: params.model,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        }
        throw new Error(`stub: unexpected prompt: "${sys.slice(0, 60)}"`);
      },
      chatStream(): AsyncIterable<ChatStreamFrame> {
        throw new Error("not used");
      },
      async countTokens(): Promise<number> {
        return 0;
      },
      attachmentLimits: anthropicAttachmentLimits,
    };
    const recorder = buildRecordingMemory();

    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({ provider, limits: { contextWindow: null, maxOutputTokens: null } }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );

    if (result.status !== "processed") throw new Error("expected processed");
    expect(result.drained.drained).toBe(0);

    // Real-PG load-bearing: the pending row stayed in the table —
    // delete-pending-memories is only called when classification yields
    // ≥1 successful row.
    const remaining = await pgClient.unsafe<Array<{ count: string }>>(
      `SELECT count(*)::text as count FROM pending_memories WHERE user_id = $1`,
      [userId],
    );
    expect(remaining[0]?.count).toBe("1");
  });

  it("scopes a 'new' correction to the active channel and stamps channel_type on the steering_rules row", async () => {
    // End-to-end channel-scoping path — mirrors the unit test for
    // the correction extraction but validates the wiring chain
    // (transport.getActiveChannelTypes → prompt → upsertCorrection
    // → steering_rules.channel_type) under real PG.
    const { conversationId } = await seedConversation({ messageCount: 4 });
    await openActiveChannelSession(conversationId, "telegram");

    const provider: LlmProvider = {
      name: "stub",
      async chat(params: ChatParams): Promise<LlmResponse> {
        const sys = params.system ?? "";
        if (sys.includes("behavioral correction extractor")) {
          // Assert the prompt actually saw the channel context — the
          // fire's channel read must run before the
          // extractor.
          expect(sys).toContain("`telegram`");
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  corrections: [
                    {
                      rule: CHANNEL_SCOPED_RULE,
                      category: "style",
                      reasoning: "Telegram-specific formatting preference",
                      // The second turn's user row, so one turn applies it.
                      evidence: "message 2",
                      matchedExistingRuleId: null,
                      action: "new",
                      channelType: "telegram",
                    },
                  ],
                }),
              },
            ],
            stopReason: "end_turn",
            model: params.model,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        }
        if (sys.includes("memory extraction engine")) {
          return {
            content: [{ type: "text", text: JSON.stringify({ memories: [] }) }],
            stopReason: "end_turn",
            model: params.model,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        }
        throw new Error(`stub: unexpected prompt: "${sys.slice(0, 60)}"`);
      },
      chatStream(): AsyncIterable<ChatStreamFrame> {
        throw new Error("not used");
      },
      async countTokens(): Promise<number> {
        return 0;
      },
      attachmentLimits: anthropicAttachmentLimits,
    };
    const recorder = buildRecordingMemory();

    const result = await fire(
      { data: { conversationId } },
      {
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore,
        timezone: "Europe/London",
        resolveProvider: () =>
          Promise.resolve({ provider, limits: { contextWindow: null, maxOutputTokens: null } }),
        memory: recorder.memory,
      },
      { triggeredBy: "idle", runId: "run-1" },
    );

    if (result.status !== "processed") throw new Error("expected processed");
    expect(result.corrections.extracted).toBe(1);

    const rows = await db
      .select({ channelType: steeringRules.channelType })
      .from(steeringRules)
      .where(
        and(eq(steeringRules.source, "correction"), eq(steeringRules.rule, CHANNEL_SCOPED_RULE)),
      );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.channelType).toBe("telegram");
  });
});
