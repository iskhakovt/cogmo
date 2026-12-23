import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { BoundaryResolvedData } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx, mockAgentStore, mockTransportStore } from "../../test/factories.js";
import type { ChannelActions } from "../channel-actions.js";
import type { BoundaryPendingRow, TransportStore } from "../store/index.js";
import { type BoundaryActivityDeps, createBoundaryActivities } from "./activities.js";

// The resolve's own contract (drain, session, owed events and their ids) is
// covered by resolve-boundary.test.ts; these pin what the activities add.

const ROW: BoundaryPendingRow = {
  id: "b1",
  channelId: "ch-1",
  platformAddress: "chat-A",
  platformUserHandle: "tg-7",
  priorConversationId: "conv-prior",
  promptMessageId: "tg-msg:1",
  bufferedInbounds: [{ content: "hi", platformTs: "2026-05-19T12:00:00.000Z" }],
  expiresAt: new Date("2026-05-19T11:00:00.000Z"),
  createdAt: new Date("2026-05-19T10:00:00.000Z"),
};

const RESOLVED: BoundaryResolvedData = {
  boundaryId: "b1",
  channelId: "tg-ch",
  channelSessionId: "session-1",
  promptMessageId: "9001",
  resolvedConversationId: "conv-1",
  reason: "waiter_timeout",
  drainedInboundCount: 1,
};

function deps(overrides: Partial<BoundaryActivityDeps> = {}): BoundaryActivityDeps {
  return {
    runInTx: fakeRunInTx,
    transportStore: mockTransportStore(),
    agentStore: mockAgentStore(),
    owedEvents: mock<OwedEventStore>(),
    relay: mock<OwedEventRelay>(),
    defaultProfileId: "profile-default",
    janitorGraceMs: 60_000,
    channelActions: mock<ChannelActions>(),
    ...overrides,
  };
}

function storeWithRow(row: BoundaryPendingRow | undefined): TransportStore {
  return mockTransportStore({
    getBoundaryPendingById: vi.fn().mockResolvedValue(row),
    resolveUser: vi.fn().mockResolvedValue({ userId: "u-7" }),
    swapSession: vi.fn().mockResolvedValue({
      session: {
        id: "session-new",
        channelId: "ch-1",
        platformAddress: "chat-A",
        conversationId: "conv-new",
        status: "active",
        receive: "routed",
      },
      closedIds: [],
    }),
    persistInbound: vi.fn().mockResolvedValue({ id: "inbound-new" }),
    getChatDefaultProfile: vi.fn().mockResolvedValue(undefined),
    deleteBoundaryPending: vi.fn().mockResolvedValue(undefined),
  });
}

describe("resolveBoundaryAsFresh", () => {
  it("resolves the hold as fresh on its channel, owes its events and wakes the relay", async () => {
    const owedEvents = mock<OwedEventStore>();
    owedEvents.record.mockResolvedValue([]);
    const relay = mock<OwedEventRelay>();
    relay.wake.mockResolvedValue(undefined);
    const transportStore = storeWithRow(ROW);
    const agentStore = mockAgentStore({
      createConversation: vi.fn().mockResolvedValue({ id: "conv-new" }),
    });
    const { resolveBoundaryAsFresh } = createBoundaryActivities(
      deps({ transportStore, agentStore, owedEvents, relay }),
    );

    const outcome = await resolveBoundaryAsFresh({ boundaryId: "b1", channelId: "ch-1" });

    expect(outcome).toEqual({
      ok: true,
      value: { conversationId: "conv-new", drainedInboundCount: 1 },
    });
    expect(transportStore.resolveUser).toHaveBeenCalledWith(expect.anything(), "ch-1", "tg-7");
    expect(transportStore.deleteBoundaryPending).toHaveBeenCalledWith(expect.anything(), "b1");
    const recorded = expectDefined(owedEvents.record.mock.calls[0], "record call")[1];
    expect(recorded.map((event) => event.name)).toEqual([
      "inbound/arrived",
      "conversation/boundary/resolved",
    ]);
    expect(expectDefined(recorded[1], "boundary/resolved").data).toMatchObject({
      reason: "waiter_timeout",
    });
    expect(relay.wake).toHaveBeenCalledOnce();
  });

  it("returns a hold already resolved as the boundary_not_found outcome, draining nothing", async () => {
    const transportStore = storeWithRow(undefined);
    const { resolveBoundaryAsFresh } = createBoundaryActivities(deps({ transportStore }));

    const outcome = await resolveBoundaryAsFresh({ boundaryId: "ghost", channelId: "ch-1" });

    expect(outcome).toEqual({ ok: false, error: { kind: "boundary_not_found" } });
    expect(transportStore.persistInbound).not.toHaveBeenCalled();
  });

  it("returns a rejected identity as an outcome, not a failure", async () => {
    const transportStore = mockTransportStore({
      getBoundaryPendingById: vi.fn().mockResolvedValue(ROW),
      resolveUser: vi.fn().mockResolvedValue(null),
    });
    const { resolveBoundaryAsFresh } = createBoundaryActivities(deps({ transportStore }));

    const outcome = await resolveBoundaryAsFresh({ boundaryId: "b1", channelId: "ch-1" });

    expect(outcome).toEqual({ ok: false, error: { kind: "identity_rejected" } });
  });
});

describe("listExpiredBoundaries", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("scans with cutoff = now − the grace period and returns each hold's ids", async () => {
    vi.useFakeTimers({ now: new Date("2026-05-19T12:00:00.000Z") });
    const listExpired = vi.fn().mockResolvedValue([
      { id: "b1", channelId: "ch-1", platformAddress: "chat-A" },
      { id: "b2", channelId: "ch-2", platformAddress: "chat-B" },
    ]);
    const { listExpiredBoundaries } = createBoundaryActivities(
      deps({
        transportStore: mockTransportStore({ listExpiredBoundaryPending: listExpired }),
        janitorGraceMs: 60_000,
      }),
    );

    const holds = await listExpiredBoundaries();

    expect(holds).toEqual([
      { boundaryId: "b1", channelId: "ch-1" },
      { boundaryId: "b2", channelId: "ch-2" },
    ]);
    // A tick takes at most one batch; the next tick takes the rest.
    expect(listExpired).toHaveBeenCalledWith(
      expect.anything(),
      new Date("2026-05-19T11:59:00.000Z"),
      100,
    );
  });
});

describe("editBoundaryPrompt", () => {
  it("edits the prompt at the address of the session the resolution bound, and returns the verdict", async () => {
    const channelActions = mock<ChannelActions>();
    const performed = {
      kind: "performed",
      action: "edit_boundary_prompt",
      outcome: "edited",
    } as const;
    channelActions.perform.mockResolvedValue(performed);
    const getSession = vi.fn().mockResolvedValue({
      id: "session-1",
      channelId: "tg-ch",
      platformAddress: "42",
      conversationId: "conv-1",
      status: "active",
      receive: "routed",
    });
    const { editBoundaryPrompt } = createBoundaryActivities(
      deps({ channelActions, transportStore: mockTransportStore({ getSession }) }),
    );

    expect(await editBoundaryPrompt(RESOLVED)).toEqual(performed);
    expect(getSession).toHaveBeenCalledWith(expect.anything(), "session-1");
    expect(channelActions.perform).toHaveBeenCalledWith("tg-ch", {
      kind: "edit_boundary_prompt",
      boundaryId: "b1",
      platformAddress: "42",
      promptMessageId: "9001",
      reason: "waiter_timeout",
    });
  });

  it("edits nothing once the session's row went with its channel", async () => {
    const channelActions = mock<ChannelActions>();
    const { editBoundaryPrompt } = createBoundaryActivities(
      deps({
        channelActions,
        transportStore: mockTransportStore({ getSession: vi.fn().mockResolvedValue(undefined) }),
      }),
    );

    expect(await editBoundaryPrompt(RESOLVED)).toEqual({ kind: "no_channel" });
    expect(channelActions.perform).not.toHaveBeenCalled();
  });
});
