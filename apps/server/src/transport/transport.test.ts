import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { CodingStore } from "../agent/coding/store/index.js";
import type { Transactor } from "../db/index.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { mockAgentStore, mockTransportStore } from "../test/factories.js";
import type { AttachmentStore } from "./attachment-store.js";
import { DirectAppendQueue } from "./direct/append-queue.js";
import { DirectReplySignal } from "./direct/reply-signal.js";
import { createTransport, type TransportDeps } from "./transport.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

/** A transport with every optional dependency omitted. */
function setup(overrides: Partial<TransportDeps> = {}) {
  const transportStore = mockTransportStore();
  const agentStore = mockAgentStore();
  const transport = createTransport({
    channelId: "ch-1",
    defaultUserId: "user-1",
    defaultProfileId: "profile-1",
    runInTx: fakeRunInTx,
    transportStore,
    agentStore,
    publisher: mock<EventPublisher>({ send: vi.fn().mockResolvedValue({ ids: [] }) }),
    owedEvents: mock<OwedEventStore>(),
    owedRelay: mock<OwedEventRelay>(),
    attachments: mock<AttachmentStore>(),
    directReplySignal: new DirectReplySignal(),
    directAppendQueue: new DirectAppendQueue(),
    idleTimeoutMs: 0,
    ...overrides,
  });
  return { transport, transportStore };
}

describe("createTransport", () => {
  it('stamps sessions it opens with receive "routed" when sessionReceive is omitted', async () => {
    const { transport, transportStore } = setup();

    await transport.createConversation("addr-1", "handle-1", { isPrivate: true });

    expect(transportStore.swapSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "addr-1",
      expect.objectContaining({ receive: "routed" }),
    );
  });

  it("passes an explicit sessionReceive through", async () => {
    const { transport, transportStore } = setup({ sessionReceive: "all" });

    await transport.createConversation("addr-1", "handle-1", { isPrivate: true });

    expect(transportStore.swapSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "addr-1",
      expect.objectContaining({ receive: "all" }),
    );
  });

  it("reports each omitted optional dependency as its namespace's disabled code", async () => {
    const { transport } = setup();

    expect((await transport.repos.list())._unsafeUnwrapErr()).toEqual({
      code: "sandbox_disabled",
    });
    expect((await transport.coding.approvePlan("t-1", "handle-1"))._unsafeUnwrapErr()).toEqual({
      code: "sandbox_disabled",
    });
    expect((await transport.skills.list("handle-1"))._unsafeUnwrapErr()).toEqual({
      code: "skills_disabled",
    });
    expect(
      (
        await transport.pipelines.resolveGate(
          { form: "index", runId: "r-1", action: "approve", token: "tok" },
          "handle-1",
        )
      )._unsafeUnwrapErr(),
    ).toEqual({ code: "pipelines_disabled" });
    expect((await transport.mcp.listServers("handle-1"))._unsafeUnwrapErr()).toEqual({
      code: "mcp_disabled",
    });
    expect(
      (await transport.evolution.triggerReflection("handle-1", "addr-1"))._unsafeUnwrapErr(),
    ).toEqual({ code: "evolution_unavailable" });
    expect(
      (await transport.conversations.compact("handle-1", "addr-1"))._unsafeUnwrapErr(),
    ).toEqual({ code: "compaction_unavailable" });
  });

  it("reports omitted secrets and repos dir as github_identity_unavailable", async () => {
    const { transport } = setup({ codingStore: mock<CodingStore>() });

    const res = await transport.repos.cloneAndAdd({ name: "x", remoteUrl: "git@x:y/z.git" });

    expect(res._unsafeUnwrapErr()).toMatchObject({ code: "github_identity_unavailable" });
  });

  it("hands the coding store to repos and coding", async () => {
    const codingStore = mock<CodingStore>();
    codingStore.listRepos.mockResolvedValue([]);
    codingStore.getTask.mockResolvedValue(undefined);
    const { transport } = setup({ codingStore });

    expect((await transport.repos.list())._unsafeUnwrap()).toEqual([]);
    expect(
      (await transport.coding.cancelTask("t-1", "handle-1", "user_cancelled"))._unsafeUnwrapErr(),
    ).toEqual({
      code: "task_not_found",
      taskId: "t-1",
    });
  });

  it("wires the owed-event store and the relay into emit", async () => {
    const transportStore = mockTransportStore({
      lockSession: vi.fn().mockResolvedValue({
        id: "session-1",
        channelId: "ch-1",
        platformAddress: "addr-1",
        conversationId: "conv-1",
        status: "active",
        receive: "routed",
      }),
    });
    const owedEvents = mock<OwedEventStore>();
    owedEvents.record.mockResolvedValue([]);
    const owedRelay = mock<OwedEventRelay>();
    owedRelay.wake.mockResolvedValue(undefined);
    const { transport } = setup({
      transportStore,
      owedEvents,
      owedRelay,
    });

    const result = await transport.emit("session-1", "hello", new Date("2026-01-01"));

    expect(result.isOk()).toBe(true);
    expect(owedEvents.record).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({
        name: "inbound/arrived",
        id: "inbound-arrived-inbound-1",
        data: { conversationId: "conv-1", inboundMessageId: "inbound-1" },
      }),
    ]);
    expect(owedRelay.wake).toHaveBeenCalledOnce();
  });

  it("wires the owed-event store and the relay into repair", async () => {
    const agentStore = mockAgentStore({
      getConversation: vi.fn().mockResolvedValue({
        id: "conv-1",
        userId: "user-1",
        profileId: "profile-1",
        isPrivate: true,
        cooldownState: null,
      }),
      findHeldTurn: vi.fn().mockResolvedValue({
        id: "turn-1",
        executionKey: "temporal:turn-1",
        conversationId: "conv-1",
        batchSource: "user",
        inboundIds: ["in-1"],
        deferredIds: [],
        settlementWake: "none",
        probedCooldownEpoch: null,
        userMessageId: null,
        createdAt: new Date("2026-12-21T10:00:00.000Z"),
        status: "paused",
        pauseReason: "provider_unavailable",
        pauses: 2,
      }),
    });
    const owedEvents = mock<OwedEventStore>();
    owedEvents.record.mockResolvedValue([
      {
        kind: "owed",
        row: {
          id: "row-1",
          eventId: "turn-resume-turn-1-2",
          event: {
            name: "turn/resume.requested",
            data: { conversationId: "conv-1", turnId: "turn-1", generation: 2 },
          },
        },
      },
    ]);
    const owedRelay = mock<OwedEventRelay>();
    owedRelay.wake.mockResolvedValue(undefined);
    const { transport } = setup({ agentStore, owedEvents, owedRelay });

    const result = await transport.conversations.repair("handle-1", "conv-1");

    expect(result._unsafeUnwrap()).toEqual({ wasCoolingDown: false, resumeRequested: true });
    expect(owedEvents.record).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({ name: "turn/resume.requested", id: "turn-resume-turn-1-2" }),
    ]);
    expect(owedRelay.wake).toHaveBeenCalledOnce();
  });
});
