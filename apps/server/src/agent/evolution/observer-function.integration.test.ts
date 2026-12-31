/**
 * The Observer's function on the dev server: `conversation/idle` starts a
 * fire on the conversation's lane, and the activities' failures after their
 * retries reach the fire as the values it branches on. The activities are the
 * real ones over mocked stores and a scripted model, set per test.
 */

import { randomUUID } from "node:crypto";
import { WorkflowFailedError } from "@temporalio/client";
import { ActivityFailure, ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderConfigError } from "../../llm/resolver.js";
import type { ChatParams, LlmResponse } from "../../llm/types.js";
import { FLOW_CAPS, flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import {
  fakeRunInTx,
  mockAgentStore,
  mockProvider,
  mockTransportStore,
} from "../../test/factories.js";
import type { AgentStore, CustomCompartment, OpenTurn, PendingMemory } from "../store/index.js";
import { createObserverActivities, observerFunctions } from "./observer-function.js";

/** How the model and the stores behave in the running test. */
interface Scenario {
  corrections: "answer" | "unavailable";
  turnRead: "ok" | "fails";
  /** Whether the profile's live learned rules are past the consolidation threshold. */
  rules: "few" | "past the threshold";
  provider: "resolves" | "misconfigured";
  memories: "none" | "a turn and a pending row";
}

let scenario: Scenario;
let flow: FlowHarness;

const TURN: OpenTurn = {
  observationId: "obs-1",
  cursor: "cursor-1",
  status: "pending",
  firstMessageId: "msg-0",
  attempts: 0,
};

const MEMORY_TURN: OpenTurn = { ...TURN, observationId: "obs-2" };

/** A pending row the classifier files under the user's own compartment. */
const PENDING: PendingMemory = {
  id: "pm-1",
  content: "The mooring fee is due in June.",
  context: null,
  source: "live_retain",
  profileId: "profile-1",
  origin: { kind: "class", name: "family" },
  skillName: null,
  createdAt: new Date("2026-05-06T10:00:00Z"),
};

const COMPARTMENT: CustomCompartment = {
  id: "compartment-1",
  userId: "user-1",
  name: "sailing",
  description: "The boat.",
  createdAt: new Date("2026-05-01T00:00:00Z"),
};

const provider = mockProvider({
  chat: vi.fn(async (params: ChatParams): Promise<LlmResponse> => {
    const correcting = params.system.includes("behavioral correction extractor");
    if (correcting && scenario.corrections === "unavailable") {
      throw Object.assign(new Error("overloaded"), { status: 529 });
    }
    const classifying = params.system.includes("classifying a single fact");
    const answer = correcting
      ? { corrections: [] }
      : classifying
        ? { network: "world", compartment: COMPARTMENT.name, trust: "first-party" }
        : { memories: [] };
    return {
      content: [{ type: "text", text: JSON.stringify(answer) }],
      stopReason: "end_turn",
      model: "mock",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }),
});

const retainBatch = vi.fn().mockResolvedValue(undefined);

const resolveProvider = vi.fn(async () => {
  if (scenario.provider === "misconfigured") throw new ProviderConfigError("no route for m");
  return { provider, limits: { contextWindow: null, maxOutputTokens: null } };
});

const store: AgentStore = mockAgentStore({
  listOpenTurns: vi.fn(async (_tx, { phase }) => {
    if (phase === "corrections") return [TURN];
    return scenario.memories === "none" ? [] : [MEMORY_TURN];
  }),
  getProfile: vi.fn(async (tx, id) => {
    const profile = await mockAgentStore().getProfile(tx, id);
    return profile && { ...profile, profileClass: "family" };
  }),
  listCustomCompartments: vi.fn().mockResolvedValue([COMPARTMENT]),
  getPendingMemories: vi.fn(async () => (scenario.memories === "none" ? [] : [PENDING])),
  getTurnObservation: vi.fn().mockResolvedValue({ status: "pending", attempts: 0 }),
  countLiveLearnedRules: vi.fn(async () => (scenario.rules === "few" ? 0 : 21)),
  transitionPendingTurn: vi.fn().mockResolvedValue({ kind: "transitioned" }),
  recordTurnAttempt: vi.fn().mockResolvedValue({ kind: "transitioned" }),
  listTurnMessages: vi.fn().mockImplementation(async () => {
    if (scenario.turnRead === "fails") throw new Error("connection reset");
    return [
      { role: "user", content: "Be brief.", id: "msg-0", cursor: TURN.cursor },
      { role: "assistant", content: "Sure.", id: "msg-1", cursor: TURN.cursor },
    ];
  }),
});

beforeAll(async () => {
  flow = await startFlowHarness(observerFunctions(), FLOW_CAPS, {
    activities: {
      ...createObserverActivities({
        runInTx: fakeRunInTx,
        agentStore: store,
        transportStore: mockTransportStore(),
        resolveProvider,
        memory: { retainBatch },
        timezone: "Europe/London",
      }),
    },
  });
});

afterAll(async () => {
  await flow?.close();
});

beforeEach(() => {
  scenario = {
    corrections: "answer",
    turnRead: "ok",
    rules: "few",
    provider: "resolves",
    memories: "none",
  };
  vi.clearAllMocks();
});

/** Emit one `conversation/idle` and wait for its fire's workflow to close. */
async function idle(): Promise<{ workflowId: string; result: Promise<unknown> }> {
  const event = {
    name: "conversation/idle" as const,
    id: `idle-${randomUUID()}`,
    data: { conversationId: "conv-1" },
  };
  expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
  const workflowId = flowWorkflowId("observer", event.id);
  const handle = flow.temporal.client.workflow.getHandle(workflowId);
  await until(async () => {
    try {
      await handle.describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  return { workflowId, result: handle.result() };
}

function correctionCalls(): number {
  return vi
    .mocked(provider.chat)
    .mock.calls.filter(([p]) => p.system.includes("behavioral correction extractor")).length;
}

describe("observer", () => {
  it("runs a fire on conversation/idle and records it", { timeout: 30_000 }, async () => {
    const { result } = await idle();

    expect(await result).toMatchObject({
      status: "processed",
      conversationId: "conv-1",
      eventId: "evo-1",
      failedPhases: [],
    });
    expect(store.transitionPendingTurn).toHaveBeenCalledWith(expect.anything(), {
      id: "obs-1",
      to: { status: "applied" },
    });
    expect(store.recordEvolutionEvent).toHaveBeenCalledOnce();
  });

  it("extracts a turn's memories and drains a row into the user's compartment", {
    timeout: 30_000,
  }, async () => {
    scenario.memories = "a turn and a pending row";

    const { workflowId, result } = await idle();

    expect(await result).toMatchObject({ status: "processed", failedPhases: [] });
    expect(store.transitionPendingTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "obs-2" }),
    );
    expect(retainBatch).toHaveBeenCalledExactlyOnceWith("user-1", [
      expect.objectContaining({
        documentId: "pm-1",
        tags: expect.arrayContaining(["compartment:sailing", "profile_class:family"]),
      }),
    ]);
    // The fire that passes a compartment and a profile, so the history check sees both.
    await recordHistory(flow, "observer", workflowId, null);
  });

  it("leaves a turn uncounted when its extraction stays unavailable through the retries", {
    timeout: 30_000,
  }, async () => {
    scenario.corrections = "unavailable";

    const { result } = await idle();

    expect(await result).toMatchObject({ status: "processed", failedPhases: ["corrections"] });
    // Two attempts, then the phase gives up without counting the turn.
    expect(correctionCalls()).toBe(2);
    expect(store.recordTurnAttempt).not.toHaveBeenCalled();
  });

  it("counts a turn whose step fails through its retries for another reason", {
    timeout: 30_000,
  }, async () => {
    scenario.turnRead = "fails";

    const { result } = await idle();

    expect(await result).toMatchObject({ status: "processed", failedPhases: ["corrections"] });
    expect(store.recordTurnAttempt).toHaveBeenCalledWith(expect.anything(), {
      id: "obs-1",
      from: "pending",
      seen: 0,
      // The kind, not the error: a row stores no statement's parameters.
      failure: { kind: "exhausted", message: "observeCorrectionTurn: internal" },
      giveUp: false,
    });
  });

  it("consolidates the learned rules once they pass the threshold", {
    timeout: 30_000,
  }, async () => {
    scenario.rules = "past the threshold";

    const { workflowId, result } = await idle();

    expect(await result).toMatchObject({
      status: "processed",
      corrections: { consolidationNeeded: true },
      consolidation: { mergedGroups: 0, rulesRemoved: 0 },
      failedPhases: [],
    });
    await recordHistory(flow, "observer-consolidation", workflowId, null);
  });

  it("fails the fire without a retry or a row when the model doesn't resolve", {
    timeout: 30_000,
  }, async () => {
    scenario.provider = "misconfigured";

    const { result } = await idle();

    const failure = await result.then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(WorkflowFailedError);
    const cause = failure instanceof WorkflowFailedError ? failure.cause : null;
    expect(cause).toBeInstanceOf(ActivityFailure);
    expect(cause?.cause).toBeInstanceOf(ApplicationFailure);
    expect(cause?.cause).toMatchObject({ type: "config", nonRetryable: true });
    expect(resolveProvider).toHaveBeenCalledOnce();
    expect(store.recordEvolutionEvent).not.toHaveBeenCalled();
  });
});
