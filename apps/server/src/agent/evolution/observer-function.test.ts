import { ApplicationFailure } from "@temporalio/common";
import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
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
  observerFunction,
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
  };
}

describe("observerFunction", () => {
  it("runs one fire at a time per conversation, on a lane of its own", () => {
    const fn = observerFunction();

    expect(fn).toMatchObject({
      id: "observer",
      trigger: "conversation/idle",
      workflowType: "observerWorkflow",
      lane: { scope: "observer", limit: 1 },
      debounce: null,
      cancelOn: null,
    });
    const event = {
      name: "conversation/idle",
      id: "e",
      data: { conversationId: "conv-9" },
    } as const;
    expect(fn.lane?.key?.(event)).toBe("conv-9");
  });
});

describe("createObserverActivities", () => {
  it("fails a step without the message of what it threw, and logs the error", async () => {
    const error = new Error('insert failed: params: "Lives in Berlin"');
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const activities = createObserverActivities(
      deps({ deletePendingMemories: vi.fn().mockRejectedValue(error) }),
    );

    const thrown = await activities
      .deletePendingMemoryBatch({ ids: ["pending-1"] })
      .catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toMatchObject({
      message: "deletePendingMemoryBatch failed; the worker logged its error",
      nonRetryable: false,
    });
    expect(logged).toHaveBeenCalledWith(
      { err: error, step: "deletePendingMemoryBatch" },
      "observer: step failed",
    );
    logged.mockRestore();
  });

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

  it("fails as extraction_unavailable when the compartments don't load", async () => {
    const calls = createObserverCalls(
      deps({ listCustomCompartments: vi.fn().mockRejectedValue(new Error("connection reset")) }),
    );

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
        profileClass: null,
        runId: "run-1",
      })
      .catch((e: unknown) => e);

    expect(thrown).toMatchObject({ type: "extraction_unavailable", nonRetryable: false });
  });
});
