import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { DrizzleAgentStore } from "../../agent/store/index.js";
import { messages } from "../../agent/store/schema.js";
import type { Transactor } from "../../db/index.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
import { createTestDatabase } from "../../test/pglite.js";
import type { AttachmentStore } from "../attachment-store.js";
import { DrizzleTransportStore } from "../store/index.js";
import type { ChannelSessionReceive } from "../store/schema.js";
import { createSessions } from "./sessions.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const activeSession = {
  id: "session-live",
  channelId: "ch-1",
  platformAddress: "addr-1",
  conversationId: "conv-live",
  status: "active" as const,
  receive: "routed" as const,
};

function setup(overrides?: {
  transportStore?: ReturnType<typeof mockTransportStore>;
  agentStore?: ReturnType<typeof mockAgentStore>;
  idleTimeoutMs?: number;
  runInTx?: Transactor;
}) {
  const transportStore = overrides?.transportStore ?? mockTransportStore();
  const agentStore = overrides?.agentStore ?? mockAgentStore();
  const owedEvents = mock<OwedEventStore>();
  owedEvents.record.mockResolvedValue([]);
  const relay = mock<OwedEventRelay>();
  relay.wake.mockResolvedValue(undefined);

  const sessions = createSessions({
    channelId: "ch-1",
    runInTx: overrides?.runInTx ?? fakeRunInTx,
    transportStore,
    agentStore,
    defaultProfileId: "profile-1",
    owedEvents,
    relay,
    attachments: mock<AttachmentStore>(),
    idleTimeoutMs: overrides?.idleTimeoutMs ?? 0,
    sessionReceive: "routed",
  });

  return { sessions, transportStore, agentStore, owedEvents, relay };
}

describe("resolveSession", () => {
  it("runs the lookup, the idle check and any rotation in one transaction", async () => {
    const ts = mockTransportStore({
      resolveSession: vi.fn().mockResolvedValue({
        ...activeSession,
        openedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      }),
    });
    const as = mockAgentStore({
      getLastMessageTime: vi.fn().mockResolvedValue(new Date(Date.now() - 2 * 60 * 60 * 1000)),
    });
    let transactions = 0;
    const countingRunInTx: Transactor = (cb) => {
      transactions += 1;
      return cb(FAKE_TX);
    };
    const { sessions } = setup({
      transportStore: ts,
      agentStore: as,
      idleTimeoutMs: 60 * 60 * 1000,
      runInTx: countingRunInTx,
    });

    expect(await sessions.resolveSession("addr-1")).toBeNull();
    expect(ts.resolveSession).toHaveBeenCalledWith(expect.anything(), "ch-1", "addr-1");
    expect(ts.closeSession).toHaveBeenCalledWith(expect.anything(), "session-live");
    expect(transactions).toBe(1);
  });
});

describe("createConversation", () => {
  it("returns identity_rejected when resolveUser returns null, touching nothing", async () => {
    const ts = mockTransportStore({ resolveUser: vi.fn().mockResolvedValue(null) });
    const { sessions, agentStore } = setup({ transportStore: ts });

    const result = await sessions.createConversation("addr-1", "unknown-user", {
      isPrivate: true,
    });

    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(agentStore.createConversation).not.toHaveBeenCalled();
    expect(ts.swapSession).not.toHaveBeenCalled();
  });

  it("opens a conversation for the resolved user and swaps the free address onto it", async () => {
    const ts = mockTransportStore({
      resolveUser: vi.fn().mockResolvedValue({ userId: "resolved-user-42" }),
    });
    const { sessions, agentStore } = setup({ transportStore: ts });

    const result = await sessions.createConversation("addr-1", "handle-1", { isPrivate: true });

    expect(ts.resolveUser).toHaveBeenCalledWith(expect.anything(), "ch-1", "handle-1");
    expect(agentStore.createConversation).toHaveBeenCalledWith(expect.anything(), {
      userId: "resolved-user-42",
      profileId: "profile-1",
      isPrivate: true,
    });
    expect(ts.swapSession).toHaveBeenCalledWith(expect.anything(), "ch-1", "addr-1", {
      conversationId: "conv-1",
      receive: "routed",
    });
    expect(result._unsafeUnwrap()).toEqual({
      id: "session-swapped",
      channelId: "ch-1",
      platformAddress: "addr-1",
      conversationId: "conv-1",
      status: "active",
      receive: "routed",
      profileName: "assistant",
    });
  });

  it("returns the address's active session when there is one", async () => {
    const ts = mockTransportStore({
      resolveSession: vi.fn().mockResolvedValue(activeSession),
    });
    const { sessions, agentStore } = setup({ transportStore: ts });

    const result = await sessions.createConversation("addr-1", "handle-1", { isPrivate: true });

    expect(result._unsafeUnwrap()).toMatchObject(activeSession);
    expect(agentStore.createConversation).not.toHaveBeenCalled();
    expect(ts.swapSession).not.toHaveBeenCalled();
  });

  it("with supersede, swaps the address onto the fresh conversation under the explicit profile, consulting nothing", async () => {
    const ts = mockTransportStore({
      resolveSession: vi.fn().mockResolvedValue(activeSession),
    });
    const { sessions, agentStore } = setup({ transportStore: ts });

    const result = await sessions.createConversation("addr-1", "handle-1", {
      isPrivate: true,
      supersede: true,
      profileId: "profile-explicit",
    });

    expect(ts.resolveSession).not.toHaveBeenCalled();
    expect(ts.closeSession).not.toHaveBeenCalled();
    expect(agentStore.createConversation).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-1",
      profileId: "profile-explicit",
      isPrivate: true,
    });
    expect(ts.swapSession).toHaveBeenCalledWith(expect.anything(), "ch-1", "addr-1", {
      conversationId: "conv-1",
      receive: "routed",
    });
    expect(result._unsafeUnwrap()).toMatchObject({
      id: "session-swapped",
      conversationId: "conv-1",
      profileName: "assistant",
    });
  });
});

describe("closeSession", () => {
  it("delegates to the store transition and returns its outcome", async () => {
    const transportStore = mockTransportStore({
      closeSession: vi.fn().mockResolvedValue({ kind: "stale", status: "closed" }),
    });
    const { sessions } = setup({ transportStore });
    const outcome = await sessions.closeSession("session-1");
    expect(transportStore.closeSession).toHaveBeenCalledWith(expect.anything(), "session-1");
    expect(outcome).toEqual({ kind: "stale", status: "closed" });
  });
});

describe("closeActiveSession", () => {
  it("closes by address on the scoped channel and returns the store's outcome", async () => {
    const transportStore = mockTransportStore({
      closeActiveSession: vi.fn().mockResolvedValue({ kind: "none" }),
    });
    const { sessions } = setup({ transportStore });
    const outcome = await sessions.closeActiveSession("addr-1");
    expect(transportStore.closeActiveSession).toHaveBeenCalledWith(
      expect.anything(),
      "ch-1",
      "addr-1",
    );
    expect(outcome).toEqual({ kind: "none" });
  });
});

describe("emit", () => {
  it("persists the inbound and owes its inbound/arrived in the same transaction, then wakes the relay", async () => {
    const ts = mockTransportStore({
      lockSession: vi.fn().mockResolvedValue({
        id: "session-1",
        channelId: "ch-1",
        platformAddress: "addr-1",
        conversationId: "conv-1",
        status: "active",
        receive: "routed",
      }),
    });
    const { sessions, owedEvents, relay } = setup({ transportStore: ts });

    const result = await sessions.emit("session-1", "hello", new Date("2026-01-01"));

    expect(result._unsafeUnwrap()).toEqual({ inboundMessageId: "inbound-1" });

    expect(ts.persistInbound).toHaveBeenCalledWith(expect.anything(), {
      channelSessionId: "session-1",
      conversationId: "conv-1",
      content: "hello",
      platformTs: new Date("2026-01-01"),
      source: "user",
    });
    expect(owedEvents.record).toHaveBeenCalledWith(FAKE_TX, [
      expect.objectContaining({
        name: "inbound/arrived",
        id: "inbound-arrived-inbound-1",
        data: { conversationId: "conv-1", inboundMessageId: "inbound-1" },
      }),
    ]);
    expect(relay.wake).toHaveBeenCalledOnce();
  });

  it("wakes the relay and succeeds without awaiting its pass", async () => {
    const ts = mockTransportStore({
      lockSession: vi.fn().mockResolvedValue({ ...activeSession, id: "session-1" }),
    });
    const { sessions, relay } = setup({ transportStore: ts });
    // A pass that never ends: emit resolving at all proves it did not await it.
    relay.wake.mockReturnValue(new Promise<void>(() => {}));

    const result = await sessions.emit("session-1", "hello", new Date());

    expect(result.isOk()).toBe(true);
    expect(relay.wake).toHaveBeenCalledOnce();
  });

  it("wakes the relay only once the transaction commits", async () => {
    const ts = mockTransportStore({
      lockSession: vi.fn().mockResolvedValue({ ...activeSession, id: "session-1" }),
    });
    const rollingBack: Transactor = async (cb) => {
      await cb(FAKE_TX);
      throw new Error("commit failed");
    };
    const { sessions, owedEvents, relay } = setup({ transportStore: ts, runInTx: rollingBack });

    await expect(sessions.emit("session-1", "hello", new Date())).rejects.toThrow("commit failed");

    expect(owedEvents.record).toHaveBeenCalledOnce();
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("throws out of the transaction when the fresh inbound's event id reads as refused", async () => {
    const ts = mockTransportStore({
      lockSession: vi.fn().mockResolvedValue({ ...activeSession, id: "session-1" }),
    });
    const { sessions, owedEvents, relay } = setup({ transportStore: ts });
    owedEvents.record.mockResolvedValue([
      { kind: "refused", eventId: "inbound-arrived-inbound-1", reason: "invalid_event" },
    ]);

    await expect(sessions.emit("session-1", "hello", new Date())).rejects.toThrow(
      "inbound-arrived-inbound-1",
    );

    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("returns session_not_found when no row exists", async () => {
    const { sessions, transportStore } = setup();
    const result = await sessions.emit("nonexistent", "hello", new Date());
    expect(result._unsafeUnwrapErr()).toEqual({
      code: "session_not_found",
      sessionId: "nonexistent",
    });
    expect(transportStore.lockSession).toHaveBeenCalledWith(expect.anything(), "nonexistent");
    expect(transportStore.getSession).not.toHaveBeenCalled();
  });

  it("refuses a closed session as session_closed instead of persisting into its superseded conversation", async () => {
    const ts = mockTransportStore({
      lockSession: vi.fn().mockResolvedValue({
        id: "session-1",
        channelId: "ch-1",
        platformAddress: "addr-1",
        conversationId: "conv-old",
        status: "closed",
        receive: "routed",
      }),
    });
    const { sessions, owedEvents, relay } = setup({ transportStore: ts });

    const result = await sessions.emit("session-1", "hello", new Date());

    expect(result._unsafeUnwrapErr()).toEqual({ code: "session_closed", sessionId: "session-1" });
    expect(ts.persistInbound).not.toHaveBeenCalled();
    expect(owedEvents.record).not.toHaveBeenCalled();
    expect(relay.wake).not.toHaveBeenCalled();
  });
});

describe("resumeConversation", () => {
  const ownedPrivate = {
    getConversation: vi
      .fn()
      .mockResolvedValue({ id: "conv-1", userId: "user-1", profileId: "p1", isPrivate: true }),
  };

  it("resolves the alias for the caller and swaps the address onto the conversation", async () => {
    const agentStore = mockAgentStore({
      ...ownedPrivate,
      findConversationByAlias: vi.fn().mockResolvedValue({ conversationId: "conv-1" }),
    });
    const { sessions, transportStore } = setup({ agentStore });

    const res = await sessions.resumeConversation("addr-1", "handle-1", { alias: "work" });

    expect(agentStore.findConversationByAlias).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      "work",
    );
    expect(transportStore.swapSession).toHaveBeenCalledWith(expect.anything(), "ch-1", "addr-1", {
      conversationId: "conv-1",
      receive: "routed",
    });
    expect(res._unsafeUnwrap()).toMatchObject({ id: "session-swapped", conversationId: "conv-1" });
  });

  it("accepts a conversationId target directly, skipping the alias lookup", async () => {
    const agentStore = mockAgentStore(ownedPrivate);
    const { sessions } = setup({ agentStore });

    const res = await sessions.resumeConversation("addr-1", "handle-1", {
      conversationId: "conv-1",
    });

    expect(res.isOk()).toBe(true);
    expect(agentStore.findConversationByAlias).not.toHaveBeenCalled();
  });

  it("returns identity_rejected for an unknown handle", async () => {
    const ts = mockTransportStore({ resolveUser: vi.fn().mockResolvedValue(null) });
    const { sessions } = setup({ transportStore: ts });
    const res = await sessions.resumeConversation("addr-1", "nobody", { alias: "work" });
    expect(res._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
  });

  it("returns conversation_not_found when the alias resolves to nothing", async () => {
    const { sessions } = setup();
    const res = await sessions.resumeConversation("addr-1", "handle-1", { alias: "ghost" });
    expect(res._unsafeUnwrapErr()).toEqual({ code: "conversation_not_found" });
  });

  it("passes the resume transition's refusal through", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi
        .fn()
        .mockResolvedValue({ id: "c1", userId: "someone-else", profileId: "p", isPrivate: true }),
    });
    const { sessions, transportStore } = setup({ agentStore });

    const res = await sessions.resumeConversation("addr-1", "handle-1", {
      conversationId: "c1",
    });

    expect(res._unsafeUnwrapErr()).toMatchObject({ code: "access_denied" });
    expect(transportStore.swapSession).not.toHaveBeenCalled();
  });
});

describe("acceptKeyed", () => {
  const TS = new Date("2026-12-10T09:00:00.000Z");

  it("accepts in one transaction scoped to the channel, then wakes the relay", async () => {
    const ts = mockTransportStore({
      lockActiveDirectClient: vi.fn().mockResolvedValue({ id: "client-1" }),
      resolveUser: vi.fn().mockResolvedValue({ userId: "user-1" }),
      resolveSession: vi.fn().mockResolvedValue({ ...activeSession, id: "session-1" }),
      lockSession: vi.fn().mockResolvedValue({ ...activeSession, id: "session-1" }),
    });
    let transactions = 0;
    const countingRunInTx: Transactor = (cb) => {
      transactions += 1;
      return cb(FAKE_TX);
    };
    const { sessions, owedEvents, relay } = setup({
      transportStore: ts,
      runInTx: countingRunInTx,
    });

    const result = await sessions.acceptKeyed("hash", "main", "hello", TS, "key-1");

    expect(result._unsafeUnwrap()).toEqual({
      inboundMessageId: "inbound-1",
      conversationId: "conv-live",
      replayed: false,
    });
    expect(transactions).toBe(1);
    expect(ts.resolveSession).toHaveBeenCalledWith(expect.anything(), "ch-1", "client-1/main");
    expect(ts.insertKeyedUserInbound).toHaveBeenCalledWith(expect.anything(), {
      channelSessionId: "session-1",
      conversationId: "conv-live",
      content: "hello",
      platformTs: TS,
      idempotencyKey: "direct:client-1:key-1",
    });
    expect(owedEvents.record).toHaveBeenCalledOnce();
    expect(relay.wake).toHaveBeenCalledOnce();
  });

  it("wakes no relay for a replay", async () => {
    const ts = mockTransportStore({
      lockActiveDirectClient: vi.fn().mockResolvedValue({ id: "client-1" }),
      findKeyedUserInbound: vi.fn().mockResolvedValue({
        id: "inbound-1",
        conversationId: "conv-1",
        content: "hello",
        platformTs: TS,
        platformAddress: "client-1/main",
      }),
    });
    const { sessions, relay, owedEvents } = setup({ transportStore: ts });

    const result = await sessions.acceptKeyed("hash", "main", "hello", TS, "key-1");

    expect(result._unsafeUnwrap()).toMatchObject({ replayed: true });
    expect(ts.insertKeyedUserInbound).not.toHaveBeenCalled();
    expect(owedEvents.record).not.toHaveBeenCalled();
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("wakes no relay for a refusal", async () => {
    const { sessions, relay } = setup();

    const result = await sessions.acceptKeyed("hash", "main", "hello", TS, "key-1");

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "unauthorized" });
    expect(relay.wake).not.toHaveBeenCalled();
  });
});

describe("directStatus", () => {
  const ID = "0190f5a0-0000-7000-8000-000000000000";

  it("reads in one transaction, scoped to the channel and the token's client", async () => {
    const ts = mockTransportStore({
      findActiveDirectClient: vi.fn().mockResolvedValue({ id: "client-1" }),
      findClientInbound: vi
        .fn()
        .mockResolvedValue({ conversationId: "conv-1", batchStatus: "claimed", turnId: "turn-1" }),
    });
    let transactions = 0;
    const countingRunInTx: Transactor = (cb) => {
      transactions += 1;
      return cb(FAKE_TX);
    };
    const { sessions } = setup({ transportStore: ts, runInTx: countingRunInTx });

    const result = await sessions.directStatus("hash", ID);

    expect(result._unsafeUnwrap()).toEqual({ state: "running" });
    expect(transactions).toBe(1);
    expect(ts.findActiveDirectClient).toHaveBeenCalledWith(expect.anything(), "hash");
    expect(ts.findClientInbound).toHaveBeenCalledWith(expect.anything(), {
      channelId: "ch-1",
      clientId: "client-1",
      inboundMessageId: ID,
    });
  });
});

describe("closeDirectSession", () => {
  it("locks the client, then closes its address's session on the channel, in one transaction", async () => {
    const ts = mockTransportStore({
      lockActiveDirectClient: vi.fn().mockResolvedValue({ id: "client-1" }),
      closeActiveSession: vi.fn().mockResolvedValue({ kind: "closed", sessionId: "session-9" }),
    });
    let transactions = 0;
    const countingRunInTx: Transactor = (cb) => {
      transactions += 1;
      return cb(FAKE_TX);
    };
    const { sessions } = setup({ transportStore: ts, runInTx: countingRunInTx });

    const result = await sessions.closeDirectSession("hash", "main");

    expect(result._unsafeUnwrap()).toEqual({ closedSessionId: "session-9" });
    expect(transactions).toBe(1);
    expect(ts.lockActiveDirectClient).toHaveBeenCalledWith(expect.anything(), "hash");
    expect(ts.closeActiveSession).toHaveBeenCalledWith(expect.anything(), "ch-1", "client-1/main");
    const [lockOrder] = vi.mocked(ts.lockActiveDirectClient).mock.invocationCallOrder;
    const [closeOrder] = vi.mocked(ts.closeActiveSession).mock.invocationCallOrder;
    expect(expectDefined(lockOrder, "lock")).toBeLessThan(expectDefined(closeOrder, "close"));
  });
});

// Real stores: the opening time the idle check reads is the row's own `created_at`.
describe("a conversation resumed after the idle window", () => {
  const HOUR_MS = 60 * 60 * 1000;
  const transportStore = new DrizzleTransportStore();
  const agentStore = new DrizzleAgentStore();
  let tx: Transactor;
  let close: () => Promise<void>;
  let channelId: string;
  let conversationId: string;

  beforeAll(async () => {
    ({ tx, close } = await createTestDatabase());
    await tx(async (trx) => {
      const { id: userId } = await agentStore.createUser(trx);
      const profile = expectOk(
        await agentStore.createProfile(trx, {
          userId: null,
          name: "assistant",
          basePrompt: "prompt",
          model: "model",
          toolSet: [],
        }),
      );
      channelId = (
        await transportStore.createChannel(trx, {
          type: "direct",
          credentials: {},
          identityMode: "fixed",
        })
      ).id;
      await transportStore.createWildcardIdentity(trx, { userId, channelId });
      conversationId = (
        await agentStore.createConversation(trx, {
          userId,
          profileId: profile.id,
          isPrivate: true,
        })
      ).id;
      expectOk(await agentStore.setAlias(trx, userId, conversationId, "work"));
      await trx.insert(messages).values({
        conversationId,
        role: "user",
        content: "hello",
        profileId: profile.id,
        model: "model",
        lastInboundMessageId: "00000000-0000-7000-8000-000000000001",
        outputTokens: -1,
        createdAt: new Date(Date.now() - 2 * HOUR_MS),
      });
    });
  });

  afterAll(async () => {
    await close();
  });

  it.each<{ by: "alias" | "id"; sessionReceive: Exclude<ChannelSessionReceive, "none"> }>([
    { by: "alias", sessionReceive: "routed" },
    { by: "id", sessionReceive: "routed" },
    { by: "id", sessionReceive: "all" },
  ])("takes the first message, by $by with receive $sessionReceive", async (scenario) => {
    const owedEvents = mock<OwedEventStore>();
    owedEvents.record.mockResolvedValue([]);
    const sessions = createSessions({
      channelId,
      runInTx: tx,
      transportStore,
      agentStore,
      defaultProfileId: "unused",
      owedEvents,
      relay: mock<OwedEventRelay>(),
      attachments: mock<AttachmentStore>(),
      idleTimeoutMs: HOUR_MS,
      sessionReceive: scenario.sessionReceive,
    });
    const address = `${scenario.by}-${scenario.sessionReceive}`;

    const resumed = expectOk(
      await sessions.resumeConversation(
        address,
        "handle",
        scenario.by === "alias" ? { alias: "work" } : { conversationId },
      ),
    );
    const resolved = expectDefined(await sessions.resolveSession(address), "resumed session");

    expect(resolved).toEqual(resumed);
    expect(resolved.conversationId).toBe(conversationId);
    expect((await sessions.emit(resolved.id, "hi again", new Date())).isOk()).toBe(true);
  });
});
