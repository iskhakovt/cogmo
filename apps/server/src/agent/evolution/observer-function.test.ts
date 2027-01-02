import { Context } from "@temporalio/activity";
import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import {
  mockAgentStore,
  mockProvider,
  mockResolver,
  mockTransportStore,
} from "../../test/factories.js";
import type { AgentStore } from "../store/index.js";
import {
  createObserverActivities,
  createObserverCalls,
  type ObserverDeps,
  observerFunctions,
} from "./observer-function.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

function deps(
  store: Partial<AgentStore>,
  resolveProvider = mockResolver(mockProvider()),
): ObserverDeps {
  return {
    runInTx: fakeRunInTx,
    agentStore: mockAgentStore(store),
    transportStore: mockTransportStore(),
    resolveProvider,
    memory: { retainBatch: vi.fn() },
    timezone: "Europe/London",
  };
}

describe("observerFunctions", () => {
  const byId = new Map(observerFunctions().map((fn) => [fn.id, fn]));

  it("runs one fire at a time per conversation, an idle one or a follow-up, on one lane", () => {
    const idle = expectDefined(byId.get("observer"), "observer");
    const backlog = expectDefined(byId.get("observer-backlog"), "observer-backlog");
    const lane = { scope: "observer", limit: 1 };

    expect(idle).toMatchObject({
      trigger: "conversation/idle",
      workflowType: "observerWorkflow",
      lane,
    });
    expect(backlog).toMatchObject({
      trigger: "observer/backlog",
      workflowType: "observerWorkflow",
      lane,
    });
    const data = { conversationId: "conv-9", chain: 1 };
    expect(idle.lane?.key?.({ name: "conversation/idle", id: "e", data })).toBe("conv-9");
    expect(backlog.lane?.key?.({ name: "observer/backlog", id: "e", data })).toBe("conv-9");
  });

  it("holds a delayed follow-up on no lane, so it keeps no other fire waiting", () => {
    expect(byId.get("observer-backlog-delay")).toMatchObject({
      trigger: "observer/backlog-delayed",
      workflowType: "observerBacklogDelayWorkflow",
      lane: null,
    });
  });
});

describe("createObserverActivities", () => {
  it("fails the fire on a model that doesn't resolve, typed `config` and not retried", async () => {
    const resolveProvider = vi.fn().mockRejectedValue(new ProviderConfigError("no route for m"));
    const activities = createObserverActivities(
      deps(
        {
          getConversation: vi.fn().mockResolvedValue({ userId: "user-1", profileId: "profile-1" }),
          getProfile: vi.fn().mockResolvedValue({
            model: "m",
            extractionModel: null,
            profileClass: null,
            memoryScope: null,
          }),
        },
        resolveProvider,
      ),
    );

    const thrown = await activities
      .loadObserverFire({ conversationId: "conv-1" })
      .catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toMatchObject({
      type: "config",
      message: "config",
      nonRetryable: true,
      details: [{ kind: "config" }],
    });
  });

  it("skips a private profile's conversation, resolving no model", async () => {
    const profile = await mockAgentStore().getProfile(FAKE_TX, "profile-1");
    const resolveProvider = vi.fn(mockResolver(mockProvider()));
    const activities = createObserverActivities(
      deps(
        {
          getProfile: vi
            .fn()
            .mockResolvedValue({ ...expectDefined(profile, "profile"), private: true }),
        },
        resolveProvider,
      ),
    );

    expect(await activities.loadObserverFire({ conversationId: "conv-1" })).toEqual({
      ok: true,
      value: { kind: "skipped", reason: "private_profile" },
    });
    expect(resolveProvider).not.toHaveBeenCalled();
  });

  it("merges nothing for a call that names no user, as one scheduled before the field was", async () => {
    const d = deps({});
    const calls = createObserverCalls(d);

    const result = await calls.consolidateCorrectionRules({ profileId: "p", model: "m" });

    expect(result).toEqual({ ok: true, value: { mergedGroups: 0, rulesRemoved: 0 } });
    expect(d.agentStore.getCorrections).not.toHaveBeenCalled();
  });

  describe("a heartbeating step that throws", () => {
    const error = new Error('select failed: params: "Lives in Berlin"');

    async function thrownWith(signal: AbortSignal): Promise<unknown> {
      vi.spyOn(Context, "current").mockReturnValue(mock<Context>({ cancellationSignal: signal }));
      const activities = createObserverActivities(
        deps({ getPendingMemories: vi.fn().mockRejectedValue(error) }),
      );
      return activities
        .retainPendingMemoryBatch({ userId: "user-1", rows: [] })
        .catch((e: unknown) => e);
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("fails as a cancellation, without the thrown message, once the activity is cancelled", async () => {
      vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const cancel = new AbortController();
      cancel.abort();

      const thrown = await thrownWith(cancel.signal);

      expect(thrown).toBeInstanceOf(CancelledFailure);
      expect(String(thrown)).not.toContain("Lives in Berlin");
    });

    it("fails as itself while the activity runs", async () => {
      expect(await thrownWith(new AbortController().signal)).toBe(error);
    });
  });
});

describe("a turn step's inputs", () => {
  const TURN = {
    observationId: "obs-1",
    cursor: "cursor-1",
    status: "pending",
    firstMessageId: "msg-0",
    attempts: 0,
  } as const;

  it.each([
    ["a model that doesn't resolve", "config", new ProviderConfigError("no route for m"), true],
    [
      "a provider lookup that fails",
      "extraction_unavailable",
      new Error("connection reset"),
      false,
    ],
  ] as const)(
    "fails on %s as %s, not as the turn's failure",
    async (_l, kind, error, nonRetryable) => {
      const calls = createObserverCalls(deps({}, vi.fn().mockRejectedValue(error)));

      const thrown = await calls
        .observeCorrectionTurn({
          conversationId: "conv-1",
          turn: TURN,
          scope: { userId: "user-1", profileId: "profile-1", seesUserRules: true },
          activeChannelTypes: [],
          model: "m",
        })
        .catch((e: unknown) => e);

      expect(thrown).toBeInstanceOf(ApplicationFailure);
      expect(thrown).toMatchObject({ type: kind, nonRetryable, details: [{ kind }] });
    },
  );

  it.each([
    [
      "the compartments don't load",
      { listCustomCompartments: vi.fn().mockRejectedValue(new Error("connection reset")) },
    ],
  ])("fails as extraction_unavailable when %s, extracting nothing", async (_l, overrides) => {
    const provider = mockProvider();
    const calls = createObserverCalls(deps(overrides, mockResolver(provider)));

    const thrown = await calls
      .observeMemoryTurn({
        turn: TURN,
        fire: {
          conversationId: "conv-1",
          userId: "user-1",
          profileId: "profile-1",
          seesUserRules: true,
        },
        model: "m",
        runId: "run-1",
      })
      .catch((e: unknown) => e);

    expect(thrown).toMatchObject({ type: "extraction_unavailable", nonRetryable: false });
    expect(provider.chat).not.toHaveBeenCalled();
  });
});
