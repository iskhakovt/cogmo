import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { EventPublisher } from "../../inngest/durable.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
import type { BoundaryPendingRow } from "../store/index.js";
import { createBoundary } from "./boundary.js";

const FAKE_TX = { __mockTx: true } as never;

const START = {
  platformAddress: "chat-X",
  platformUserHandle: "tg-7",
  priorConversationId: "conv-prior",
  promptMessageId: "tg-msg:1",
  firstInbound: { content: "hello", platformTs: "2026-05-19T12:00:00.000Z" },
  timeoutMs: 30_000,
};

const HELD: BoundaryPendingRow = {
  id: "b1",
  channelId: "ch-1",
  platformAddress: "chat-X",
  platformUserHandle: "tg-7",
  priorConversationId: "conv-prior",
  promptMessageId: "tg-msg:1",
  bufferedInbounds: [START.firstInbound],
  expiresAt: new Date("2026-05-19T12:00:30.000Z"),
  createdAt: new Date("2026-05-19T12:00:00.000Z"),
};

function boundaryWith(send: EventPublisher["send"]) {
  const transportStore = mockTransportStore({
    createBoundaryPending: vi.fn().mockResolvedValue({ id: "b1" }),
    getBoundaryPendingById: vi.fn().mockResolvedValue(HELD),
    resolveUser: vi.fn().mockResolvedValue({ userId: "user-7" }),
    persistInbound: vi.fn().mockResolvedValue({ id: "inbound-1" }),
    swapSession: vi.fn().mockResolvedValue({
      session: {
        id: "session-resumed",
        channelId: "ch-1",
        platformAddress: "chat-X",
        conversationId: "conv-prior",
        receive: "all",
        status: "active",
      },
      closedIds: [],
    }),
    deleteBoundaryPending: vi.fn().mockResolvedValue(undefined),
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
  });
  const calls: string[] = [];
  const owedEvents = mock<OwedEventStore>();
  owedEvents.record.mockImplementation(async () => {
    calls.push("record");
    return [];
  });
  const relay = mock<OwedEventRelay>();
  relay.wake.mockImplementation(async () => {
    calls.push("wake");
  });
  const runInTx: Transactor = async (cb) => {
    const result = await cb(FAKE_TX);
    calls.push("commit");
    return result;
  };
  const boundary = createBoundary({
    channelId: "ch-1",
    runInTx,
    transportStore,
    agentStore,
    inngest: { send },
    owedEvents,
    relay,
    defaultProfileId: "profile-default",
  });
  return { boundary, transportStore, owedEvents, calls };
}

describe("boundary.start", () => {
  it("commits the hold, then announces it to the waiter", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const { boundary, transportStore } = boundaryWith(send);

    await expect(boundary.start(START)).resolves.toEqual({ boundaryId: "b1" });

    expect(transportStore.createBoundaryPending).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ channelId: "ch-1", bufferedInbounds: [START.firstInbound] }),
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "conversation/boundary/pending",
        id: "boundary-pending-b1",
        data: { boundaryId: "b1", channelId: "ch-1", platformAddress: "chat-X", timeoutMs: 30_000 },
      }),
    );
  });

  it("returns the committed hold when the announcement fails: the janitor resolves it", async () => {
    const { boundary } = boundaryWith(vi.fn().mockRejectedValue(new Error("inngest unreachable")));

    await expect(boundary.start(START)).resolves.toEqual({ boundaryId: "b1" });
  });
});

describe("boundary.resolve", () => {
  it("owes the drained arrivals and the resolution in its transaction, and wakes the relay after the commit", async () => {
    const { boundary, owedEvents, calls } = boundaryWith(vi.fn());

    const resolved = await boundary.resolve({
      boundaryId: "b1",
      choice: { kind: "resume-prior" },
      reason: "user_resume",
    });

    expect(resolved.isOk()).toBe(true);
    const owed = owedEvents.record.mock.calls.flatMap(([, events]) => events.map((e) => e.id));
    expect(owed).toEqual(["inbound-arrived-inbound-1", "boundary-resolved-b1"]);
    expect(calls).toEqual(["record", "commit", "wake"]);
  });
});
