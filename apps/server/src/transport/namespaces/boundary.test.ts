import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { EventPublisher } from "../../inngest/durable.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
import { createBoundary } from "./boundary.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const START = {
  platformAddress: "chat-X",
  platformUserHandle: "tg-7",
  priorConversationId: "conv-prior",
  promptMessageId: "tg-msg:1",
  firstInbound: { content: "hello", platformTs: "2026-05-19T12:00:00.000Z" },
  timeoutMs: 30_000,
};

function boundaryWith(send: EventPublisher["send"]) {
  const transportStore = mockTransportStore({
    createBoundaryPending: vi.fn().mockResolvedValue({ id: "b1" }),
  });
  const boundary = createBoundary({
    channelId: "ch-1",
    runInTx: fakeRunInTx,
    transportStore,
    agentStore: mockAgentStore(),
    inngest: { send },
    owedEvents: mock<OwedEventStore>(),
    relay: mock<OwedEventRelay>(),
    defaultProfileId: "profile-default",
  });
  return { boundary, transportStore };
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
