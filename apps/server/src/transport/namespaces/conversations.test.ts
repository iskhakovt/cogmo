import { err } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import type { CompactConversationResult } from "../../agent/conversation/compact-conversation.js";
import type { Turn } from "../../agent/store/turns.js";
import type { Transactor } from "../../db/index.js";
import { AllProvidersFailedError } from "../../llm/fallback.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import { OwedEventSchema } from "../../temporal/owed/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
import { createConversations } from "./conversations.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

/** An owed-event store that records every event as `owed`. */
function owedEventsRecording() {
  const owedEvents = mock<Pick<OwedEventStore, "record">>();
  owedEvents.record.mockImplementation(async (_tx, events) =>
    events.map((event) => ({
      kind: "owed" as const,
      row: {
        id: "row-1",
        eventId: event.id,
        event: OwedEventSchema.parse({ name: event.name, data: event.data }),
      },
    })),
  );
  return owedEvents;
}

function setup(overrides?: {
  transportStore?: ReturnType<typeof mockTransportStore>;
  agentStore?: ReturnType<typeof mockAgentStore>;
  owedEvents?: MockProxy<Pick<OwedEventStore, "record">>;
}) {
  const transportStore = overrides?.transportStore ?? mockTransportStore();
  const agentStore = overrides?.agentStore ?? mockAgentStore();
  const owedEvents = overrides?.owedEvents ?? owedEventsRecording();
  const relay = mock<Pick<OwedEventRelay, "wake">>();
  relay.wake.mockResolvedValue(undefined);
  const conversations = createConversations({
    channelId: "ch-1",
    runInTx: fakeRunInTx,
    transportStore,
    agentStore,
    owedEvents,
    relay,
    defaultProfileId: "profile-1",
    mcpRegistry: undefined,
    compactConversation: undefined,
  });
  return { conversations, transportStore, agentStore, owedEvents, relay };
}

describe("conversations.setAlias", () => {
  it("returns access_denied when caller does not own the conversation", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockResolvedValue({ id: "c1", userId: "someone-else", profileId: "p", isPrivate: true }),
    });
    const transportStore = mockTransportStore({
      resolveUser: vi.fn().mockResolvedValue({ userId: "user-1" }),
    });
    const { conversations } = setup({ transportStore, agentStore });

    const res = await conversations.setAlias("handle", "c1", "work");
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toMatchObject({ code: "access_denied" });
  });

  it("rejects non-private conversations with access_denied", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockResolvedValue({ id: "c1", userId: "user-1", profileId: "p", isPrivate: false }),
    });
    const { conversations } = setup({ agentStore });

    const res = await conversations.setAlias("handle", "c1", "work");
    expect(res._unsafeUnwrapErr()).toMatchObject({
      code: "access_denied",
      reason: expect.stringContaining("non-private"),
    });
  });

  it("maps alias_taken through", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockResolvedValue({ id: "c1", userId: "user-1", profileId: "p", isPrivate: true }),
      setAlias: vi.fn().mockResolvedValue(err({ kind: "alias_taken" })),
    });
    const { conversations } = setup({ agentStore });

    const res = await conversations.setAlias("handle", "c1", "work");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "alias_taken" });
  });
});

describe("conversations.getMessages", () => {
  it("returns identity_rejected when the handle doesn't resolve", async () => {
    const transportStore = mockTransportStore({ resolveUser: vi.fn().mockResolvedValue(null) });
    const { conversations } = setup({ transportStore });
    const res = await conversations.getMessages("handle", "c1");
    expect(res._unsafeUnwrapErr()).toMatchObject({ code: "identity_rejected" });
  });

  it("returns conversation_not_found for a missing conversation", async () => {
    const agentStore = mockAgentStore({ getConversation: vi.fn().mockResolvedValue(undefined) });
    const { conversations } = setup({ agentStore });
    const res = await conversations.getMessages("handle", "c1");
    expect(res._unsafeUnwrapErr()).toMatchObject({ code: "conversation_not_found" });
  });

  it("returns access_denied when caller does not own the conversation", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockResolvedValue({ id: "c1", userId: "someone-else", profileId: "p", isPrivate: true }),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.getMessages("handle", "c1");
    expect(res._unsafeUnwrapErr()).toMatchObject({ code: "access_denied" });
  });

  it("returns access_denied for the caller's own non-private conversation", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockResolvedValue({ id: "c1", userId: "user-1", profileId: "p", isPrivate: false }),
      listMessages: vi.fn().mockResolvedValue([]),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.getMessages("handle", "c1");
    expect(res._unsafeUnwrapErr()).toMatchObject({
      code: "access_denied",
      reason: expect.stringContaining("non-private"),
    });
    expect(agentStore.listMessages).not.toHaveBeenCalled();
  });

  it("flattens content to text and drops tool-only turns", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockResolvedValue({ id: "c1", userId: "user-1", profileId: "p", isPrivate: true }),
      listMessages: vi.fn().mockResolvedValue([
        { id: "m1", role: "user", content: "hello" },
        {
          id: "m2",
          role: "assistant",
          content: [
            { type: "text", text: "hi " },
            { type: "text", text: "there" },
          ],
        },
        {
          id: "m3",
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "x", input: {} }],
        },
        {
          id: "m4",
          role: "user",
          content: [{ type: "tool_result", toolUseId: "t1", content: "ok" }],
        },
      ]),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.getMessages("handle", "c1");
    expect(res._unsafeUnwrap()).toEqual([
      { id: "m1", role: "user", text: "hello", attachments: [] },
      { id: "m2", role: "assistant", text: "hi there", attachments: [] },
    ]);
  });

  it("lists a scheduled skill's result among the messages", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockResolvedValue({ id: "c1", userId: "user-1", profileId: "p", isPrivate: true }),
      listMessages: vi
        .fn()
        .mockResolvedValue([{ id: "m2", role: "user", content: "and in euros?" }]),
      listPlacedNotices: vi
        .fn()
        .mockResolvedValue([{ id: "m1", skillName: "rates", text: "USD 1.17" }]),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.getMessages("handle", "c1");
    expect(res._unsafeUnwrap().map(({ id }) => id)).toEqual(["m1", "m2"]);
  });
});

describe("conversations.setProfile", () => {
  it("returns conversation_not_found when conversation missing", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue(null),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.setProfile("handle", "c1", "p1");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "conversation_not_found" });
  });

  it("allows switching to an org profile (user_id = null)", async () => {
    const setConversationProfile = vi.fn();
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-1",
        profileId: "p-old",
        isPrivate: true,
        cooldownState: null,
      }),
      getProfileOwner: vi.fn().mockResolvedValue({ userId: null }),
      setConversationProfile,
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.setProfile("handle", "c1", "p-org");
    expect(res.isOk()).toBe(true);
    expect(setConversationProfile).toHaveBeenCalledWith(expect.anything(), "c1", "p-org");
  });

  it("keeps a private profile's conversation with it, and lets a switch to the same profile pass", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-1",
        profileId: "p-mail",
        isPrivate: true,
        cooldownState: null,
      }),
      getProfileOwner: vi.fn().mockResolvedValue({ userId: "user-1" }),
      holdProfileMark: vi.fn().mockResolvedValue({ private: true }),
    });
    const { conversations } = setup({ agentStore });

    const away = await conversations.setProfile("handle", "c1", "p-work");
    expect(away._unsafeUnwrapErr()).toEqual({ code: "private_profile_conversation" });
    expect(agentStore.holdProfileMark).toHaveBeenCalledWith(expect.anything(), "p-mail");
    expect(agentStore.setConversationProfile).not.toHaveBeenCalled();

    expect((await conversations.setProfile("handle", "c1", "p-mail")).isOk()).toBe(true);
  });

  const OPEN = { profileClass: null, memoryScope: null };
  const INSIDER = { profileClass: "sealed", memoryScope: null };
  const GRANTED = {
    profileClass: null,
    memoryScope: { compartments: ["work"], trust: ["any" as const], profileClasses: ["sealed"] },
  };
  const SEALED = { kind: "class", name: "sealed" } as const;
  const UNCLASSED = { kind: "unclassed" } as const;

  it.each([
    // The profile left the class since.
    {
      held: "under it once",
      spoken: [SEALED, UNCLASSED],
      turn: false,
      from: OPEN,
      to: OPEN,
      moves: false,
    },
    {
      held: "under it once",
      spoken: [SEALED, UNCLASSED],
      turn: false,
      from: OPEN,
      to: GRANTED,
      moves: true,
    },
    // A turn that hasn't written its row yet.
    { held: "by a turn", spoken: [], turn: true, from: INSIDER, to: OPEN, moves: false },
    { held: "by a turn", spoken: [], turn: true, from: INSIDER, to: GRANTED, moves: true },
    // Moved into the class by mistake, and nothing said since.
    {
      held: "without a word",
      spoken: [UNCLASSED],
      turn: false,
      from: INSIDER,
      to: OPEN,
      moves: true,
    },
  ] as const)(
    "moves a conversation held $held to a profile of $to.profileClass: $moves",
    async ({ spoken, turn, from, to, moves }) => {
      const profiles = new Map<string, object>([
        ["p-from", { id: "p-from", userId: "user-1", private: false, ...from }],
        ["p-to", { id: "p-to", userId: "user-1", private: false, ...to }],
      ]);
      const agentStore = mockAgentStore({
        getConversation: vi.fn().mockResolvedValue({
          id: "c1",
          userId: "user-1",
          profileId: "p-from",
          isPrivate: true,
          cooldownState: null,
        }),
        getProfileOwner: vi.fn().mockResolvedValue({ userId: "user-1" }),
        getProfile: vi.fn().mockImplementation(async (_tx, id: string) => profiles.get(id)),
        listProfileClasses: vi.fn().mockResolvedValue([{ name: "sealed", restricted: true }]),
        listSpokenOrigins: vi.fn().mockResolvedValue(spoken),
        findHeldTurn: vi.fn().mockResolvedValue(turn && { id: "t1" }),
      });
      const { conversations } = setup({ agentStore });

      const res = await conversations.setProfile("handle", "c1", "p-to");

      expect(res.isOk()).toBe(moves);
      if (res.isErr()) expect(res.error).toEqual({ code: "restricted_conversation" });
      expect(agentStore.setConversationProfile).toHaveBeenCalledTimes(moves ? 1 : 0);
    },
  );

  it("rejects switching to another user's profile", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockResolvedValue({ id: "c1", userId: "user-1", profileId: "p-old", isPrivate: true }),
      getProfileOwner: vi.fn().mockResolvedValue({ userId: "user-2" }),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.setProfile("handle", "c1", "p-their");
    expect(res._unsafeUnwrapErr()).toMatchObject({
      code: "access_denied",
      reason: expect.stringContaining("not visible"),
    });
  });

  // Auto-repair clear trigger — switching profile is a context change
  // that should end any active cooldown so the new profile's
  // provider/tools get a clean slate. Same-tx so a partial commit
  // can't leave "switched profile but still cooling down". Verify
  // the clear fires when cooldown_state was set.
  it("clears cooldown_state in the same tx as the profile switch", async () => {
    const setConversationProfile = vi.fn();
    const clearCooldown = vi.fn();
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-1",
        profileId: "p-old",
        isPrivate: true,
        cooldownState: {
          lastErroredAt: "2026-05-19T11:00:00.000Z",
          cooldownSeconds: 60,
          consecutiveFailures: 1,
        },
      }),
      getProfileOwner: vi.fn().mockResolvedValue({ userId: "user-1" }),
      setConversationProfile,
      clearCooldown,
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.setProfile("handle", "c1", "p-new");
    expect(res.isOk()).toBe(true);
    expect(setConversationProfile).toHaveBeenCalledWith(expect.anything(), "c1", "p-new");
    expect(clearCooldown).toHaveBeenCalledWith(expect.anything(), "c1");
  });

  // Symmetric to the success-path clear in handle-message:
  // skipping the UPDATE when cooldown_state is already NULL avoids
  // a per-call pointless write.
  it("does NOT call clearCooldown when cooldown_state was already NULL", async () => {
    const clearCooldown = vi.fn();
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-1",
        profileId: "p-old",
        isPrivate: true,
        cooldownState: null,
      }),
      getProfileOwner: vi.fn().mockResolvedValue({ userId: "user-1" }),
      clearCooldown,
    });
    const { conversations } = setup({ agentStore });
    await conversations.setProfile("handle", "c1", "p-new");
    expect(clearCooldown).not.toHaveBeenCalled();
  });
});

describe("conversations.repair", () => {
  const OWNED_CONVERSATION = {
    id: "c1",
    userId: "user-1",
    profileId: "p1",
    isPrivate: true,
    cooldownState: null,
  };

  function heldTurn(status: "open" | "paused"): Turn {
    const fields = {
      id: "turn-1",
      executionKey: "temporal:turn-1",
      conversationId: "c1",
      batchSource: "user" as const,
      inboundIds: ["in-1"],
      deferredIds: [],
      settlementWake: "none" as const,
      probedCooldownEpoch: null,
      userMessageId: null,
      interruptWakeId: null,
      createdAt: new Date("2026-12-21T10:00:00.000Z"),
    };
    return status === "paused"
      ? { ...fields, status, pauseReason: "provider_unavailable", pauses: 2 }
      : { ...fields, status, pauses: 0 };
  }

  it("returns identity_rejected when handle does not resolve", async () => {
    const transportStore = mockTransportStore({
      resolveUser: vi.fn().mockResolvedValue(null),
    });
    const { conversations } = setup({ transportStore });
    const res = await conversations.repair("ghost", "c1");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
  });

  it("returns conversation_not_found when conversation missing", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue(null),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.repair("handle", "c1");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "conversation_not_found" });
  });

  it("returns access_denied when caller does not own the conversation", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-other",
        profileId: "p1",
        isPrivate: true,
        cooldownState: {
          lastErroredAt: "2026-05-19T11:00:00.000Z",
          cooldownSeconds: 60,
          consecutiveFailures: 1,
        },
      }),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.repair("handle", "c1");
    expect(res._unsafeUnwrapErr()).toMatchObject({
      code: "access_denied",
      reason: expect.stringContaining("not owned"),
    });
  });

  it("clears cooldown_state and reports wasCoolingDown: true", async () => {
    const clearCooldown = vi.fn();
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-1",
        profileId: "p1",
        isPrivate: true,
        cooldownState: {
          lastErroredAt: "2026-05-19T11:00:00.000Z",
          cooldownSeconds: 60,
          consecutiveFailures: 1,
        },
      }),
      clearCooldown,
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.repair("handle", "c1");
    expect(res._unsafeUnwrap()).toEqual({ wasCoolingDown: true, resumeRequested: false });
    expect(clearCooldown).toHaveBeenCalledWith(expect.anything(), "c1");
  });

  it("is idempotent on conversations not cooling down and skips the write", async () => {
    const clearCooldown = vi.fn();
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-1",
        profileId: "p1",
        isPrivate: true,
        cooldownState: null,
      }),
      clearCooldown,
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.repair("handle", "c1");
    expect(res._unsafeUnwrap()).toEqual({ wasCoolingDown: false, resumeRequested: false });
    expect(clearCooldown).not.toHaveBeenCalled();
  });

  it("records turn/resume.requested for the paused turn's generation in the repair's transaction", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue(OWNED_CONVERSATION),
      findHeldTurn: vi.fn().mockResolvedValue(heldTurn("paused")),
    });
    const { conversations, owedEvents, relay } = setup({ agentStore });

    const res = await conversations.repair("handle", "c1");

    expect(res._unsafeUnwrap()).toEqual({ wasCoolingDown: false, resumeRequested: true });
    expect(agentStore.findHeldTurn).toHaveBeenCalledWith(FAKE_TX, "c1");
    expect(owedEvents.record).toHaveBeenCalledTimes(1);
    expect(owedEvents.record).toHaveBeenCalledWith(FAKE_TX, [
      expect.objectContaining({
        name: "turn/resume.requested",
        id: "turn-resume-turn-1-2",
        data: { conversationId: "c1", turnId: "turn-1", generation: 2 },
      }),
    ]);
    expect(relay.wake).toHaveBeenCalledTimes(1);
  });

  it("records no resume when the held turn is open", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue(OWNED_CONVERSATION),
      findHeldTurn: vi.fn().mockResolvedValue(heldTurn("open")),
    });
    const { conversations, owedEvents, relay } = setup({ agentStore });

    const res = await conversations.repair("handle", "c1");

    expect(res._unsafeUnwrap()).toEqual({ wasCoolingDown: false, resumeRequested: false });
    expect(owedEvents.record).not.toHaveBeenCalled();
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("reports no resume when the generation's owed row is refused", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue(OWNED_CONVERSATION),
      findHeldTurn: vi.fn().mockResolvedValue(heldTurn("paused")),
    });
    const owedEvents = mock<Pick<OwedEventStore, "record">>();
    owedEvents.record.mockImplementation(async (_tx, events) =>
      events.map((event) => ({
        kind: "refused" as const,
        eventId: event.id,
        reason: "invalid_event" as const,
      })),
    );
    const { conversations, relay } = setup({ agentStore, owedEvents });

    const res = await conversations.repair("handle", "c1");

    expect(res._unsafeUnwrap()).toEqual({ wasCoolingDown: false, resumeRequested: false });
    expect(relay.wake).not.toHaveBeenCalled();
  });
});

describe("conversations.summary", () => {
  function makeAgentStore(overrides?: Parameters<typeof mockAgentStore>[0]) {
    return mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-1",
        profileId: "p1",
        isPrivate: true,
        cooldownState: null,
        voiceMode: null,
      }),
      getProfile: vi.fn().mockResolvedValue({
        id: "p1",
        userId: "user-1",
        name: "main",
        basePrompt: "",
        model: "claude-sonnet-4-6",
        summarizationModel: null,
        extractionModel: null,
        autoRecall: "heuristic",
        voiceMode: "auto",
        toolSet: ["recall_memory", "retain_memory"],
        memoryScope: null,
      }),
      getConversationStats: vi.fn().mockResolvedValue({
        createdAt: new Date("2026-04-16T10:00:00Z"),
        messageCount: 7,
        lastMessageAt: new Date("2026-04-16T11:30:00Z"),
      }),
      getAliasForConversation: vi.fn().mockResolvedValue("work"),
      getLastTokens: vi.fn().mockResolvedValue({ inputTokens: 12_345, outputTokens: 678 }),
      getActiveRules: vi.fn().mockResolvedValue([
        { rule: "Operator", section: "always", channelType: null },
        { rule: "Learned", section: "learned", channelType: null },
        { rule: "Default", section: "channel_defaults", channelType: "telegram" },
      ]),
      ...overrides,
    });
  }

  function makeTransportStore() {
    return mockTransportStore({
      resolveSession: vi.fn().mockResolvedValue({
        id: "s1",
        channelId: "ch-1",
        platformAddress: "addr-1",
        conversationId: "c1",
        status: "active",
        receive: "routed",
      }),
    });
  }

  it("returns identity_rejected when handle does not resolve", async () => {
    const transportStore = mockTransportStore({
      resolveUser: vi.fn().mockResolvedValue(null),
    });
    const { conversations } = setup({ transportStore });
    const res = await conversations.summary("ghost", "addr-1");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
  });

  it("returns ok(null) when no active session for the address", async () => {
    const { conversations } = setup();
    const res = await conversations.summary("handle", "addr-empty");
    expect(res._unsafeUnwrap()).toBeNull();
  });

  it("returns ok(null) when conversation is not owned by the caller (mirrors getCurrent)", async () => {
    const agentStore = makeAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-other",
        profileId: "p1",
        isPrivate: true,
        cooldownState: null,
        voiceMode: null,
      }),
    });
    const { conversations } = setup({ agentStore, transportStore: makeTransportStore() });
    const res = await conversations.summary("handle", "addr-1");
    expect(res._unsafeUnwrap()).toBeNull();
  });

  it("returns profile_not_found when profile row is missing", async () => {
    const agentStore = makeAgentStore({
      getProfile: vi.fn().mockResolvedValue(undefined),
    });
    const { conversations } = setup({ agentStore, transportStore: makeTransportStore() });
    const res = await conversations.summary("handle", "addr-1");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "profile_not_found" });
  });

  it("returns conversation_not_found when stats row is missing (race)", async () => {
    const agentStore = makeAgentStore({
      getConversationStats: vi.fn().mockResolvedValue(undefined),
    });
    const { conversations } = setup({ agentStore, transportStore: makeTransportStore() });
    const res = await conversations.summary("handle", "addr-1");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "conversation_not_found" });
  });

  it("aggregates conversation, profile, last-turn tokens, steering rules, and budget", async () => {
    const agentStore = makeAgentStore();
    const { conversations } = setup({ agentStore, transportStore: makeTransportStore() });
    const res = await conversations.summary("handle", "addr-1");
    const value = res._unsafeUnwrap();
    expect(value).toMatchObject({
      conversationId: "c1",
      alias: "work",
      cooldownState: null,
      messageCount: 7,
      profile: {
        id: "p1",
        name: "main",
        model: "claude-sonnet-4-6",
        toolCount: 2,
        autoRecall: "heuristic",
      },
      lastTurn: { inputTokens: 12_345, outputTokens: 678 },
      steeringRulesCount: 3,
    });
    expect(agentStore.getActiveRules).toHaveBeenCalledWith(expect.anything(), {
      profileId: "p1",
      userId: "user-1",
      seesUserRules: true,
      mayBeShown: expect.any(Function),
    });
    // claude-sonnet-4-6: contextWindow 1_000_000 - maxOutputTokens 64_000 - safetyBuffer 10_000
    expect(value?.contextBudget).toBe(926_000);
    // No mcpRegistry wired in setup() → mcp namespace is null.
    expect(value?.mcp).toBeNull();
  });

  it("counts the rules a third-party profile renders, without the user's instruction rules", async () => {
    const agentStore = makeAgentStore({
      getProfile: vi.fn().mockResolvedValue({
        id: "p1",
        userId: "user-1",
        name: "plugin",
        basePrompt: "",
        model: "claude-sonnet-4-6",
        summarizationModel: null,
        extractionModel: null,
        autoRecall: "heuristic",
        voiceMode: "auto",
        toolSet: [],
        memoryScope: { compartments: ["personal"], trust: ["any"] },
      }),
    });
    const { conversations } = setup({ agentStore, transportStore: makeTransportStore() });

    await conversations.summary("handle", "addr-1");

    expect(agentStore.getActiveRules).toHaveBeenCalledWith(expect.anything(), {
      profileId: "p1",
      userId: "user-1",
      seesUserRules: false,
      mayBeShown: expect.any(Function),
    });
  });

  it("counts the rules its profile may be shown, by their class", async () => {
    const agentStore = makeAgentStore({
      listProfileClasses: vi.fn().mockResolvedValue([{ name: "sealed", restricted: true }]),
    });
    const { conversations } = setup({ agentStore, transportStore: makeTransportStore() });

    await conversations.summary("handle", "addr-1");

    const [call] = vi.mocked(agentStore.getActiveRules).mock.calls;
    const scope = call?.[1];
    expect(scope?.mayBeShown({ kind: "unclassed" })).toBe(true);
    expect(scope?.mayBeShown({ kind: "class", name: "sealed" })).toBe(false);
  });

  it("normalizes missing last-turn tokens to null", async () => {
    const agentStore = makeAgentStore({
      getLastTokens: vi.fn().mockResolvedValue(undefined),
    });
    const { conversations } = setup({ agentStore, transportStore: makeTransportStore() });
    const res = await conversations.summary("handle", "addr-1");
    expect(res._unsafeUnwrap()?.lastTurn).toBeNull();
  });

  it("returns contextBudget=null when the model is unknown to both DB and LiteLLM", async () => {
    // Resolver still returns a conservative default for the agent loop,
    // but `/status` elides the budget so the UI doesn't display the
    // resolver's guess as fact.
    const agentStore = makeAgentStore({
      getProfile: vi.fn().mockResolvedValue({
        id: "p1",
        userId: "user-1",
        name: "main",
        basePrompt: "",
        model: "totally-made-up-model-xyz-2099",
        summarizationModel: null,
        extractionModel: null,
        autoRecall: "heuristic",
        voiceMode: "auto",
        toolSet: [],
        memoryScope: null,
      }),
    });
    const { conversations } = setup({ agentStore, transportStore: makeTransportStore() });
    const res = await conversations.summary("handle", "addr-1");
    expect(res._unsafeUnwrap()?.contextBudget).toBeNull();
  });
});

describe("conversations.setVoiceMode", () => {
  it("returns identity_rejected when handle does not resolve", async () => {
    const transportStore = mockTransportStore({
      resolveUser: vi.fn().mockResolvedValue(null),
    });
    const { conversations } = setup({ transportStore });
    const res = await conversations.setVoiceMode("ghost", "c1", "always");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
  });

  it("returns conversation_not_found when conversation missing", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue(null),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.setVoiceMode("handle", "c1", "always");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "conversation_not_found" });
  });

  it("returns access_denied when caller does not own the conversation", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-other",
        profileId: "p1",
        isPrivate: true,
        cooldownState: null,
        voiceMode: null,
      }),
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.setVoiceMode("handle", "c1", "always");
    expect(res._unsafeUnwrapErr()).toMatchObject({
      code: "access_denied",
      reason: expect.stringContaining("not owned"),
    });
  });

  it("persists the override on success (always)", async () => {
    const setConversationVoiceMode = vi.fn();
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-1",
        profileId: "p1",
        isPrivate: true,
        status: "active",
        voiceMode: null,
      }),
      setConversationVoiceMode,
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.setVoiceMode("handle", "c1", "always");
    expect(res.isOk()).toBe(true);
    expect(setConversationVoiceMode).toHaveBeenCalledWith(expect.anything(), "c1", "always");
  });

  it("clears the override when called with null", async () => {
    const setConversationVoiceMode = vi.fn();
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "c1",
        userId: "user-1",
        profileId: "p1",
        isPrivate: true,
        status: "active",
        voiceMode: "always",
      }),
      setConversationVoiceMode,
    });
    const { conversations } = setup({ agentStore });
    const res = await conversations.setVoiceMode("handle", "c1", null);
    expect(res.isOk()).toBe(true);
    expect(setConversationVoiceMode).toHaveBeenCalledWith(expect.anything(), "c1", null);
  });
});

describe("conversations.compact", () => {
  function buildCompactTransport(
    opts: {
      identity?: { userId: string } | null;
      session?: { conversationId: string } | null;
      conv?: { id: string; userId: string } | null;
      compactConversation?: (id: string) => Promise<CompactConversationResult>;
    } = {},
  ) {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue(opts.conv ?? null),
    });
    const transportStore = mockTransportStore({
      resolveUser: vi
        .fn()
        .mockResolvedValue(opts.identity === undefined ? { userId: "user-1" } : opts.identity),
      resolveSession: vi.fn().mockResolvedValue(opts.session ?? null),
    });
    const conversations = createConversations({
      channelId: "ch-1",
      runInTx: fakeRunInTx,
      transportStore,
      agentStore,
      owedEvents: owedEventsRecording(),
      relay: { wake: vi.fn().mockResolvedValue(undefined) },
      defaultProfileId: "profile-1",
      mcpRegistry: undefined,
      compactConversation: opts.compactConversation,
    });
    return { conversations };
  }

  const OWNED = {
    identity: { userId: "user-1" },
    session: { conversationId: "c1" },
    conv: { id: "c1", userId: "user-1" },
  };

  it("compaction_unavailable when the driver isn't wired", async () => {
    const { conversations } = buildCompactTransport({});
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "compaction_unavailable" });
  });

  it("identity_rejected without invoking the driver", async () => {
    const driver = vi.fn();
    const { conversations } = buildCompactTransport({
      identity: null,
      compactConversation: driver,
    });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(driver).not.toHaveBeenCalled();
  });

  it("no_session when the address has no active conversation", async () => {
    const driver = vi.fn();
    const { conversations } = buildCompactTransport({
      identity: { userId: "user-1" },
      session: null,
      compactConversation: driver,
    });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrap()).toEqual({ status: "no_session" });
    expect(driver).not.toHaveBeenCalled();
  });

  it("no_session when the conversation belongs to someone else", async () => {
    const driver = vi.fn();
    const { conversations } = buildCompactTransport({
      identity: { userId: "user-1" },
      session: { conversationId: "c1" },
      conv: { id: "c1", userId: "other-user" },
      compactConversation: driver,
    });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrap()).toEqual({ status: "no_session" });
    expect(driver).not.toHaveBeenCalled();
  });

  it("passes the compacted outcome through", async () => {
    const driver = vi.fn().mockResolvedValue({
      status: "compacted",
      messagesSummarized: 12,
      messagesKept: 6,
      model: "claude-haiku-4-5",
    });
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrap()).toEqual({
      status: "compacted",
      messagesSummarized: 12,
      messagesKept: 6,
      model: "claude-haiku-4-5",
    });
    expect(driver).toHaveBeenCalledWith("c1");
  });

  it("passes a skip reason through", async () => {
    const driver = vi.fn().mockResolvedValue({ status: "skipped", reason: "too_short" });
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrap()).toEqual({ status: "skipped", reason: "too_short" });
  });

  it("converts a driver throw into compaction_failed rather than rejecting", async () => {
    // The method returns a Result, and the driver runs inline with no retry
    // budget behind it. An escaping rejection would skip the adapter's
    // isErr() branch and leave the user's pre-ack as the last thing they see.
    const driver = vi.fn().mockRejectedValue(new Error("boom"));
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "compaction_failed", reason: null });
  });

  it("withholds an arbitrary error's message from the reason", async () => {
    // A Drizzle failure stringifies as the whole INSERT plus its bound
    // params, which for this table is the entire summary text.
    const driver = vi
      .fn()
      .mockRejectedValue(
        new Error('Failed query: insert into "conversation_summaries" ...\nparams: secret'),
      );
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "compaction_failed", reason: null });
    expect(JSON.stringify(res._unsafeUnwrapErr())).not.toContain("secret");
  });

  it("surfaces a provider failure's status without its body", async () => {
    // 429 and 5xx are the likeliest way `/compact` fails and the only detail
    // that tells the user whether waiting helps; the body is not ours to relay.
    const overloaded = Object.assign(new Error("Overloaded: <long provider body>"), {
      status: 529,
    });
    const driver = vi.fn().mockRejectedValue(overloaded);
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    const error = res._unsafeUnwrapErr();
    expect(error).toEqual({
      code: "compaction_failed",
      reason: "the request failed with HTTP 529",
    });
    expect(JSON.stringify(error)).not.toContain("long provider body");
  });

  it("reads the status out of the fallback chain's aggregate error", async () => {
    // `FallbackLlmProvider` converts a final *retriable* failure into
    // `AllProvidersFailedError`, so 429 and 5xx — the statuses worth telling
    // the user about — never arrive as a bare error carrying `status`.
    const aggregate = new AllProvidersFailedError([
      { provider: "primary", error: Object.assign(new Error("overloaded"), { status: 529 }) },
    ]);
    const driver = vi.fn().mockRejectedValue(aggregate);
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrapErr()).toEqual({
      code: "compaction_failed",
      reason: "the request failed with HTTP 529",
    });
  });

  it("surfaces the newest status in the aggregate, skipping attempts without one", async () => {
    // A chain can end on a DNS or TLS failure after earlier attempts
    // returned the statuses that say whether waiting helps.
    const aggregate = new AllProvidersFailedError([
      { provider: "primary", error: Object.assign(new Error("rate limited"), { status: 429 }) },
      { provider: "secondary", error: Object.assign(new Error("unavailable"), { status: 503 }) },
      { provider: "tertiary", error: new Error("ENOTFOUND") },
    ]);
    const driver = vi.fn().mockRejectedValue(aggregate);
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrapErr()).toEqual({
      code: "compaction_failed",
      reason: "the request failed with HTTP 503",
    });
  });

  it("surfaces a provider-config message, which names only the model", async () => {
    const driver = vi
      .fn()
      .mockRejectedValue(new ProviderConfigError("no routing row for small-model"));
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrapErr()).toEqual({
      code: "compaction_failed",
      reason: "no routing row for small-model",
    });
  });

  it("renders a vanished conversation as no_session", async () => {
    const driver = vi.fn().mockResolvedValue({ status: "not_found", missing: "conversation" });
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrap()).toEqual({ status: "no_session" });
  });

  it("reports a vanished profile as profile_not_found, not no_session", async () => {
    // The session resolved moments earlier, so "send a message first" would
    // be advice that cannot fix anything.
    const driver = vi.fn().mockResolvedValue({ status: "not_found", missing: "profile" });
    const { conversations } = buildCompactTransport({ ...OWNED, compactConversation: driver });
    const res = await conversations.compact("h", "addr");
    expect(res._unsafeUnwrapErr()).toEqual({ code: "profile_not_found" });
  });
});

describe("conversations.create", () => {
  it("returns identity_rejected for an unknown handle and inserts nothing", async () => {
    const transportStore = mockTransportStore({ resolveUser: vi.fn().mockResolvedValue(null) });
    const { conversations, agentStore } = setup({ transportStore });

    const res = await conversations.create("tab-1", "nobody", { isPrivate: true });

    expect(res._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(agentStore.createConversation).not.toHaveBeenCalled();
  });

  it("claims the user's newest conversation before opening a private one", async () => {
    const transportStore = mockTransportStore({
      resolveUser: vi.fn().mockResolvedValue({ userId: "user-7" }),
    });
    const { conversations, agentStore } = setup({ transportStore });

    await conversations.create("tab-1", "handle-7", { isPrivate: true });

    expect(agentStore.claimNewestConversation).toHaveBeenCalledWith(expect.anything(), "user-7");
  });

  it("opens a conversation for the resolved user with the caller's privacy, and binds no session", async () => {
    const transportStore = mockTransportStore({
      resolveUser: vi.fn().mockResolvedValue({ userId: "user-7" }),
    });
    const { conversations, agentStore } = setup({ transportStore });

    const res = await conversations.create("tab-1", "handle-7", { isPrivate: false });

    expect(res._unsafeUnwrap()).toEqual({ conversationId: "conv-1" });
    expect(agentStore.createConversation).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-7",
      profileId: "profile-1",
      isPrivate: false,
    });
    expect(transportStore.getChatDefaultProfile).toHaveBeenCalledWith(
      expect.anything(),
      "ch-1",
      "tab-1",
    );
    expect(transportStore.swapSession).not.toHaveBeenCalled();
    expect(transportStore.resolveSession).not.toHaveBeenCalled();
  });
});
