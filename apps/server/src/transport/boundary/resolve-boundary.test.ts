import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
import type { BoundaryPendingRow } from "../store/index.js";
import { resolveBoundary } from "./resolve-boundary.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const baseRow: BoundaryPendingRow = {
  id: "b1",
  channelId: "ch-1",
  platformAddress: "chat-X",
  platformUserHandle: "tg-7",
  priorConversationId: "conv-prior",
  promptMessageId: "tg-msg:1",
  bufferedInbounds: [
    { content: "hello", platformTs: "2026-05-19T12:00:00.000Z" },
    { content: "are you there?", platformTs: "2026-05-19T12:00:30.000Z" },
  ],
  expiresAt: new Date("2026-05-19T12:00:30.000Z"),
  createdAt: new Date("2026-05-19T12:00:00.000Z"),
};

function makeDeps(
  overrides: {
    rowAtRead?: { row: BoundaryPendingRow | undefined };
    agentOverrides?: Parameters<typeof mockAgentStore>[0];
    transportOverrides?: Parameters<typeof mockTransportStore>[0];
  } = {},
) {
  const owedEvents = mock<OwedEventStore>();
  owedEvents.record.mockResolvedValue([]);
  const relay = mock<OwedEventRelay>();
  relay.wake.mockResolvedValue(undefined);
  const rowToReturn = overrides.rowAtRead ? overrides.rowAtRead.row : baseRow;
  const transportStore = mockTransportStore({
    getBoundaryPendingById: vi.fn().mockResolvedValue(rowToReturn),
    resolveUser: vi.fn().mockResolvedValue({ userId: "user-7" }),
    persistInbound: vi
      .fn()
      .mockResolvedValueOnce({ id: "inbound-1" })
      .mockResolvedValueOnce({ id: "inbound-2" }),
    swapSession: vi.fn(
      (
        _tx: unknown,
        channelId: string,
        platformAddress: string,
        params: { conversationId: string; receive: "none" | "routed" | "all" },
      ) =>
        Promise.resolve({
          session: {
            id: "session-resumed",
            channelId,
            platformAddress,
            ...params,
            status: "active" as const,
          },
          closedIds: [],
        }),
    ),
    deleteBoundaryPending: vi.fn().mockResolvedValue(undefined),
    getChatDefaultProfile: vi.fn().mockResolvedValue(undefined),
    ...overrides.transportOverrides,
  });
  const agentStore = mockAgentStore({
    getConversation: vi.fn().mockResolvedValue({
      id: "conv-prior",
      userId: "user-7",
      profileId: "profile-1",
      isPrivate: true,
      cooldownState: null,
      voiceMode: null,
    }),
    createConversation: vi.fn().mockResolvedValue({ id: "conv-fresh" }),
    ...overrides.agentOverrides,
  });
  return {
    deps: {
      runInTx: fakeRunInTx,
      transportStore,
      agentStore,
      owedEvents,
      relay,
      channelId: "ch-1",
      defaultProfileId: "profile-default",
    },
    owedEvents,
    relay,
    transportStore,
    agentStore,
  };
}

/** The events the resolve recorded, across its `record` calls. */
function recordedEvents(owedEvents: ReturnType<typeof mock<OwedEventStore>>): OwedEvent[] {
  return owedEvents.record.mock.calls.flatMap(([, events]) => [...events]);
}

describe("resolveBoundary", () => {
  it("resume: swaps to prior conversation, drains buffer, owes inbound events", async () => {
    const { deps, owedEvents, relay, transportStore } = makeDeps();

    const res = await resolveBoundary(deps, {
      boundaryId: "b1",
      choice: { kind: "resume-prior" },
      reason: "user_resume",
    });

    expect(res.isOk()).toBe(true);
    expect(res._unsafeUnwrap()).toEqual({
      sessionId: "session-resumed",
      conversationId: "conv-prior",
      drainedInboundCount: 2,
      platformAddress: "chat-X",
    });

    expect(transportStore.swapSession).toHaveBeenCalledWith(
      expect.anything(),
      "ch-1",
      "chat-X",
      expect.objectContaining({ conversationId: "conv-prior" }),
    );
    expect(transportStore.persistInbound).toHaveBeenCalledTimes(2);
    expect(transportStore.persistInbound).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({
        source: "user",
        channelSessionId: "session-resumed",
        conversationId: "conv-prior",
        content: "hello",
      }),
    );
    expect(transportStore.deleteBoundaryPending).toHaveBeenCalledWith(expect.anything(), "b1");

    // 2 inbound/arrived + 1 boundary/resolved, recorded in the resolve's transaction.
    expect(owedEvents.record).toHaveBeenCalledOnce();
    expect(owedEvents.record).toHaveBeenCalledWith(FAKE_TX, expect.anything());
    const recorded = recordedEvents(owedEvents);
    expect(recorded.map((e) => e.name)).toEqual([
      "inbound/arrived",
      "inbound/arrived",
      "conversation/boundary/resolved",
    ]);
    const [first, second, resolved] = recorded;
    expect(expectDefined(first, "first arrival").data).toEqual({
      conversationId: "conv-prior",
      inboundMessageId: "inbound-1",
    });
    // Ids from the rows the transaction wrote: a re-record lands on the same row.
    expect(first?.id).toBe("inbound-arrived-inbound-1");
    expect(second?.id).toBe("inbound-arrived-inbound-2");
    expect(resolved?.id).toBe("boundary-resolved-b1");
    expect(relay.wake).toHaveBeenCalledOnce();
    expect(expectDefined(resolved, "boundary/resolved").data).toEqual({
      boundaryId: "b1",
      channelId: "ch-1",
      channelSessionId: "session-resumed",
      promptMessageId: "tg-msg:1",
      resolvedConversationId: "conv-prior",
      reason: "user_resume",
      drainedInboundCount: 2,
    });
  });

  it("fresh: creates a new conversation + session and drains into it", async () => {
    const { deps, transportStore, agentStore } = makeDeps();

    const res = await resolveBoundary(deps, {
      boundaryId: "b1",
      choice: { kind: "fresh" },
      reason: "user_fresh",
    });

    expect(res.isOk()).toBe(true);
    expect(res._unsafeUnwrap()).toEqual({
      sessionId: "session-resumed",
      conversationId: "conv-fresh",
      drainedInboundCount: 2,
      platformAddress: "chat-X",
    });

    expect(agentStore.createConversation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: "user-7",
        profileId: "profile-default",
        isPrivate: true,
      }),
    );
    expect(transportStore.swapSession).toHaveBeenCalledWith(
      expect.anything(),
      "ch-1",
      "chat-X",
      expect.objectContaining({ conversationId: "conv-fresh" }),
    );
    expect(transportStore.persistInbound).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({
        channelSessionId: "session-resumed",
        conversationId: "conv-fresh",
      }),
    );
  });

  it("fresh: uses chat-default profile when one is set", async () => {
    const { deps, agentStore } = makeDeps({
      transportOverrides: {
        getChatDefaultProfile: vi.fn().mockResolvedValue({ profileId: "profile-pinned" }),
      },
    });

    await resolveBoundary(deps, {
      boundaryId: "b1",
      choice: { kind: "fresh" },
      reason: "waiter_timeout",
    });

    expect(agentStore.createConversation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ profileId: "profile-pinned" }),
    );
  });

  it("returns boundary_not_found when the row is already gone (race with another resolver)", async () => {
    const { deps, owedEvents, relay } = makeDeps({ rowAtRead: { row: undefined } });

    const res = await resolveBoundary(deps, {
      boundaryId: "b1",
      choice: { kind: "fresh" },
      reason: "waiter_timeout",
    });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toEqual({ code: "boundary_not_found" });
    expect(owedEvents.record).not.toHaveBeenCalled();
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("resume: returns access_denied when prior conversation belongs to a different user", async () => {
    const { deps, owedEvents } = makeDeps({
      agentOverrides: {
        getConversation: vi.fn().mockResolvedValue({
          id: "conv-prior",
          userId: "other-user",
          profileId: "profile-1",
          isPrivate: true,
          cooldownState: null,
          voiceMode: null,
        }),
      },
    });

    const res = await resolveBoundary(deps, {
      boundaryId: "b1",
      choice: { kind: "resume-prior" },
      reason: "user_resume",
    });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toEqual({ code: "access_denied" });
    expect(owedEvents.record).not.toHaveBeenCalled();
  });

  it("resume: returns access_denied for a non-private target, as /resume does", async () => {
    const { deps, transportStore } = makeDeps({
      agentOverrides: {
        getConversation: vi.fn().mockResolvedValue({
          id: "conv-group",
          userId: "user-7",
          profileId: "profile-1",
          isPrivate: false,
        }),
      },
    });

    const res = await resolveBoundary(deps, {
      boundaryId: "b1",
      choice: { kind: "resume-target", conversationId: "conv-group" },
      reason: "user_resume",
    });

    expect(res._unsafeUnwrapErr()).toEqual({ code: "access_denied" });
    expect(transportStore.swapSession).not.toHaveBeenCalled();
    expect(transportStore.deleteBoundaryPending).not.toHaveBeenCalled();
  });

  it("owes its events in the transaction, so the resolution stands whatever the publisher does", async () => {
    const { deps, owedEvents, relay } = makeDeps();
    // The relay's pass, which publishes, fails; the call neither awaits nor sees it.
    relay.wake.mockReturnValue(new Promise(() => {}));

    const res = await resolveBoundary(deps, {
      boundaryId: "b1",
      choice: { kind: "resume-prior" },
      reason: "user_resume",
    });

    expect(res.isOk()).toBe(true);
    expect(recordedEvents(owedEvents).map((e) => e.id)).toEqual([
      "inbound-arrived-inbound-1",
      "inbound-arrived-inbound-2",
      "boundary-resolved-b1",
    ]);
  });

  it("records in the hold's transaction: a failed record fails the resolve and wakes nothing", async () => {
    const order: string[] = [];
    const { deps, owedEvents, relay, transportStore } = makeDeps();
    owedEvents.record.mockImplementation(async () => {
      order.push("record");
      throw new Error("serialization failure");
    });
    vi.mocked(transportStore.deleteBoundaryPending).mockImplementation(async () => {
      order.push("delete");
    });

    await expect(
      resolveBoundary(deps, {
        boundaryId: "b1",
        choice: { kind: "resume-prior" },
        reason: "user_resume",
      }),
    ).rejects.toThrow("serialization failure");

    // The record shares the hold's delete's transaction, so both roll back together.
    expect(order).toEqual(["delete", "record"]);
    expect(owedEvents.record).toHaveBeenCalledWith(FAKE_TX, expect.anything());
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("throws out of the transaction when a fresh event id reads as refused", async () => {
    const { deps, owedEvents, relay } = makeDeps();
    owedEvents.record.mockResolvedValue([
      { kind: "refused", eventId: "boundary-resolved-b1", reason: "invalid_event" },
    ]);

    await expect(
      resolveBoundary(deps, {
        boundaryId: "b1",
        choice: { kind: "resume-prior" },
        reason: "user_resume",
      }),
    ).rejects.toThrow(
      "owed event boundary-resolved-b1 refused (invalid_event) before its boundary resolved",
    );
    expect(relay.wake).not.toHaveBeenCalled();
  });

  it("resume: returns identity_rejected when the handle isn't known on this channel", async () => {
    const { deps } = makeDeps({
      transportOverrides: {
        resolveUser: vi.fn().mockResolvedValue(undefined),
      },
    });

    const res = await resolveBoundary(deps, {
      boundaryId: "b1",
      choice: { kind: "resume-prior" },
      reason: "user_resume",
    });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
  });
});
