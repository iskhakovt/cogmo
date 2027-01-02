import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import type { LlmProvider } from "../../llm/provider.js";
import type { ChatParams, LlmResponse, Message } from "../../llm/types.js";
import { logger } from "../../logger.js";
import type { MemoryProvider, RetainBatchItem } from "../../memory/provider.js";
import { applicationFailureOf } from "../../temporal/activity-failure.js";
import { expectDefined } from "../../test/assertions.js";
import {
  mockAgentStore,
  mockProvider,
  mockResolver,
  mockTransportStore,
} from "../../test/factories.js";
import type {
  AgentStore,
  MemoryRule,
  OpenTurn,
  PendingMemory,
  TurnObservation,
} from "../store/index.js";
import { NO_CORRECTIONS } from "./extraction-result.js";
import type { StepFailureKind } from "./observation/settled.js";
import { ObserverStepErrorSchema } from "./observation/step-error.js";
import {
  type ObserverCalls,
  type ObserverRun,
  type ObserverSteps,
  observerSteps,
  runObserver,
} from "./observer.js";
import { createObserverCalls, type ObserverDeps, observerLog } from "./observer-function.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const HISTORY: Message[] = [
  { role: "user", content: "Search for the weather" },
  { role: "assistant", content: "It is sunny." },
  { role: "user", content: "I live in Berlin, by the way." },
  { role: "assistant", content: "Noted." },
];

const PENDING: PendingMemory[] = [
  {
    id: "pending-1",
    content: "Prefers tea over coffee",
    context: null,
    source: "live_retain",
    profileId: "profile-1",
    origin: { kind: "unclassed" },
    skillName: null,
    createdAt: new Date("2026-09-01T00:00:00Z"),
  },
];

const RULES = [
  {
    id: "rule-a",
    rule: "Be concise",
    category: "style",
    status: "live",
    observationCount: 2,
    priority: 100,
    channelType: null,
  },
  {
    id: "rule-b",
    rule: "Keep replies short",
    category: "style",
    status: "live",
    observationCount: 3,
    priority: 100,
    channelType: null,
  },
];

/** The payloads each Observer prompt answers with; a function throws instead. */
interface Answers {
  corrections: unknown;
  consolidation: unknown;
  memories: unknown;
  classification: unknown;
}

const VALID_ANSWERS: Answers = {
  corrections: { corrections: [] },
  consolidation: { groups: [] },
  memories: {
    memories: [
      {
        fact: "Lives in Berlin",
        network: "bank",
        compartment: "personal",
        trust: "first-party",
        evidence: "I live in Berlin",
      },
    ],
  },
  classification: { network: "bank", compartment: "personal", trust: "first-party" },
};

/** Routes each structured-output call to its answer by the system prompt; an `Error` answer is thrown. */
function routedProvider(overrides: Partial<Answers> = {}): LlmProvider {
  const answers = { ...VALID_ANSWERS, ...overrides };
  return mockProvider({
    chat: vi.fn(async (params: ChatParams): Promise<LlmResponse> => {
      const answer = params.system.includes("behavioral correction extractor")
        ? answers.corrections
        : params.system.includes("rule consolidation assistant")
          ? answers.consolidation
          : params.system.includes("memory extraction engine")
            ? answers.memories
            : answers.classification;
      if (answer instanceof Error) throw answer;
      return {
        content: [{ type: "text", text: JSON.stringify(answer) }],
        stopReason: "end_turn",
        model: "mock",
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    }),
  });
}

/** An outage, which the turn didn't cause: the step retries it, and then the phase fails. */
const UNAVAILABLE = Object.assign(new Error("provider unavailable"), { status: 503 });

/** The one turn the default store plans for corrections: the whole of `HISTORY`, on one cursor. */
const PLANNED_TURN: OpenTurn = {
  observationId: "obs-1",
  cursor: "cursor-1",
  status: "pending",
  firstMessageId: "msg-0",
  attempts: 0,
};

/** The same turn's memories row. */
const MEMORY_TURN: OpenTurn = { ...PLANNED_TURN, observationId: "mem-1" };

/** A plan read that answers each phase with its own turns. */
function plan(
  corrections: ReadonlyArray<OpenTurn>,
  memories: ReadonlyArray<OpenTurn> = [MEMORY_TURN],
): AgentStore["listOpenTurns"] {
  return vi.fn(async (_tx, { phase }) => (phase === "corrections" ? corrections : memories));
}

/**
 * The rows the observation ids name, `pending` with `attempts` until a
 * transition moves them, as the store holds them.
 */
function turnRows(attempts = 0) {
  const rows = new Map<string, TurnObservation>();
  const row = (id: string): TurnObservation => rows.get(id) ?? { status: "pending", attempts };
  return {
    getTurnObservation: vi.fn<AgentStore["getTurnObservation"]>(async (_tx, id) => row(id)),
    transitionPendingTurn: vi.fn<AgentStore["transitionPendingTurn"]>(async (_tx, { id, to }) => {
      const current = row(id);
      if (current.status !== "pending") return { kind: "stale", status: current.status };
      rows.set(
        id,
        to.status === "extracted"
          ? { status: "extracted", attempts: current.attempts, extraction: to.extraction }
          : { status: to.status, attempts: current.attempts },
      );
      return { kind: "transitioned" };
    }),
    transitionExtractedTurn: vi.fn<AgentStore["transitionExtractedTurn"]>(
      async (_tx, { id, to }) => {
        const current = row(id);
        if (current.status !== "extracted") return { kind: "stale", status: current.status };
        rows.set(
          id,
          to === "held_extracted"
            ? { ...current, status: "held_extracted" }
            : { status: "applied", attempts: current.attempts },
        );
        return { kind: "transitioned" };
      },
    ),
  };
}

/**
 * A correction the schema cannot accept on any retry: a reinforcement has to
 * name the rule it reinforces. The turn caused it, so it is counted on the row.
 */
const UNPARSEABLE_CORRECTIONS = {
  corrections: [{ rule: "Be concise", category: "style", reasoning: "again", action: "reinforce" }],
};

/** How a test runs a fire's steps, and the steps it called, in order. */
interface Harness {
  ids: string[];
  steps(deps: ObserverDeps): ObserverSteps;
}

/** The id a call is recorded under: its name, and the turn it observes or counts. */
function callId(name: string, args: unknown): string {
  const turnOf = (value: unknown): string | null => {
    if (typeof value !== "object" || value === null) return null;
    if ("observationId" in value && typeof value.observationId === "string") {
      return value.observationId;
    }
    return "turn" in value ? turnOf(value.turn) : null;
  };
  const turn = turnOf(args);
  return turn === null ? name : `${name}:${turn}`;
}

/** The calls over `deps`, each recorded in `ids` as it is made. */
function recordedCalls(deps: ObserverDeps, ids: string[]): ObserverCalls {
  const calls = createObserverCalls(deps);
  return new Proxy(calls, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof key !== "string" || typeof value !== "function") return value;
      return (...args: unknown[]) => {
        ids.push(callId(key, args[0]));
        return Reflect.apply(value, target, args);
      };
    },
  });
}

/** A call's throw as the workflow reads it: the kind it was typed with, else `internal`. */
function kindOf(err: unknown): StepFailureKind {
  const parsed = ObserverStepErrorSchema.safeParse(applicationFailureOf(err)?.details[0]);
  return parsed.success ? parsed.data.kind : "internal";
}

/**
 * The workflow's steps once a step has used up its retries: a call's error
 * ends its step as a failure value, read as the workflow reads it.
 */
function exhaustedRetriesStep(): Harness {
  const ids: string[] = [];
  return {
    ids,
    steps: (deps) =>
      observerSteps(recordedCalls(deps, ids), (step, err) => ({ step, kind: kindOf(err) })),
  };
}

/** Keeps one document per id, as Hindsight does; an item without one gets a fresh id, as the adapter mints. */
function documentBank(): {
  memory: Pick<MemoryProvider, "retainBatch">;
  documents: Map<string, RetainBatchItem>;
} {
  const documents = new Map<string, RetainBatchItem>();
  return {
    documents,
    memory: {
      retainBatch: vi.fn(async (_bankId: string, items: RetainBatchItem[]) => {
        for (const item of items) documents.set(item.documentId ?? randomUUID(), item);
      }),
    },
  };
}

/** The `/reflect` steps: no retries, a call's error reaches the caller as is. */
const syncStep: Harness = {
  ids: [],
  steps: (deps) =>
    observerSteps(createObserverCalls(deps), (_step, err) => {
      throw err;
    }),
};

/** Run one fire of `conv-1`. */
function fire(
  harness: Harness,
  deps: ObserverDeps,
  run: Omit<ObserverRun, "conversationId" | "chain"> & { chain?: number },
  send: Parameters<typeof runObserver>[2] = async () => {},
): ReturnType<typeof runObserver> {
  return runObserver(
    { conversationId: "conv-1", chain: 0, ...run },
    harness.steps(deps),
    send,
    observerLog,
  );
}

function observerDeps(opts: {
  provider: LlmProvider;
  store?: Partial<AgentStore>;
  memory?: Pick<MemoryProvider, "retainBatch">;
}): ObserverDeps & { agentStore: AgentStore; memory: Pick<MemoryProvider, "retainBatch"> } {
  return {
    runInTx: fakeRunInTx,
    agentStore: mockAgentStore({
      listOpenTurns: plan([PLANNED_TURN]),
      ...turnRows(),
      listTurnMessages: vi
        .fn()
        .mockResolvedValue(
          HISTORY.map((m, i) => ({ ...m, id: `msg-${i}`, cursor: PLANNED_TURN.cursor })),
        ),
      getPendingMemories: vi.fn().mockResolvedValue(PENDING),
      ...opts.store,
    }),
    transportStore: mockTransportStore(),
    resolveProvider: mockResolver(opts.provider),
    memory: opts.memory ?? { retainBatch: vi.fn().mockResolvedValue(undefined) },
    timezone: "Europe/London",
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function recordedPayload(deps: { agentStore: AgentStore }): unknown {
  const call = expectDefined(
    vi.mocked(deps.agentStore.recordEvolutionEvent).mock.calls[0],
    "recordEvolutionEvent call",
  );
  return call[1].payload;
}

describe("runObserver phase isolation", () => {
  it("extracts memories and drains pending rows when correction extraction fails", async () => {
    const deps = observerDeps({
      provider: routedProvider({ corrections: UNAVAILABLE }),
    });
    const warn = vi.spyOn(logger, "warn");

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({
      status: "processed",
      corrections: { extracted: 0, reinforced: 0, consolidationNeeded: false },
      memories: { extracted: 1 },
      drained: { drained: 1 },
    });
    expect(deps.memory.retainBatch).toHaveBeenCalledTimes(2);
    expect(deps.agentStore.deletePendingMemories).toHaveBeenCalledWith(expect.anything(), [
      "pending-1",
    ]);
    expect(deps.agentStore.recordEvolutionEvent).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conv-1",
        phase: "corrections",
        failure: expect.objectContaining({
          step: "observeCorrectionTurn",
          kind: "extraction_unavailable",
        }),
      }),
      expect.stringContaining("observer"),
    );
  });

  it("reads no transcript: each phase reads its planned turns, and the retain its turn's origin", async () => {
    const deps = observerDeps({ provider: routedProvider() });

    await fire(exhaustedRetriesStep(), deps, { triggeredBy: "idle", runId: "run-1" });

    expect(deps.agentStore.listMessages).not.toHaveBeenCalled();
    expect(deps.agentStore.listTurnMessages).toHaveBeenCalledTimes(3);
  });

  it("plans the same later steps whether or not correction extraction fails", async () => {
    const clean = exhaustedRetriesStep();
    await fire(clean, observerDeps({ provider: routedProvider() }), {
      triggeredBy: "idle",
      runId: "run-1",
    });
    const failing = exhaustedRetriesStep();
    await fire(failing, observerDeps({ provider: routedProvider({ corrections: UNAVAILABLE }) }), {
      triggeredBy: "idle",
      runId: "run-1",
    });

    // An unavailable extraction is not counted, so no step follows it.
    expect(failing.ids).toEqual(clean.ids);
    expect(clean.ids).toEqual([
      "loadObserverFire",
      "discoverCorrectionTurns",
      "observeCorrectionTurn:obs-1",
      "discoverMemoryTurns",
      "observeMemoryTurn:mem-1",
      "loadPendingMemoryBatch",
      "classifyPendingMemoryBatch",
      "retainPendingMemoryBatch",
      "deletePendingMemoryBatch",
      "recordObserverEvent",
    ]);
  });

  it("keeps the correction result and extracts memories when consolidation fails", async () => {
    const deps = observerDeps({
      provider: routedProvider({ consolidation: { groups: "not-an-array" } }),
      store: {
        getCorrections: vi.fn().mockResolvedValue(RULES),
        countLiveLearnedRules: vi.fn().mockResolvedValue(21),
      },
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({
      status: "processed",
      corrections: { consolidationNeeded: true },
      consolidation: null,
      memories: { extracted: 1 },
      drained: { drained: 1 },
    });
    expect(deps.agentStore.replaceRules).not.toHaveBeenCalled();
  });

  it("drains pending rows when a turn's retain fails, and leaves the turn extracted, uncounted", async () => {
    const retainBatch = vi
      .fn<MemoryProvider["retainBatch"]>()
      .mockRejectedValueOnce(new Error("hindsight unavailable"))
      .mockResolvedValue(undefined);
    const step = exhaustedRetriesStep();
    const deps = observerDeps({ provider: routedProvider(), memory: { retainBatch } });

    const result = await fire(step, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(result).toMatchObject({
      status: "processed",
      memories: { extracted: 0, byNetwork: {} },
      drained: { drained: 1 },
      failedPhases: ["memories"],
    });
    expect(retainBatch).toHaveBeenCalledTimes(2);
    expect(deps.agentStore.deletePendingMemories).toHaveBeenCalledOnce();
    expect(step.ids).not.toContain("recordObservationAttempt:mem-1");
    expect(deps.agentStore.recordTurnAttempt).not.toHaveBeenCalled();
    expect(await deps.agentStore.getTurnObservation(FAKE_TX, "mem-1")).toMatchObject({
      status: "extracted",
    });
  });

  it("records the fire and leaves the rows pending when the drain's retain fails", async () => {
    const retainBatch = vi
      .fn<MemoryProvider["retainBatch"]>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error("hindsight unavailable"));
    const deps = observerDeps({ provider: routedProvider(), memory: { retainBatch } });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({
      status: "processed",
      memories: { extracted: 1 },
      drained: { drained: 0, byNetwork: {} },
    });
    expect(deps.agentStore.deletePendingMemories).not.toHaveBeenCalled();
    expect(deps.agentStore.recordEvolutionEvent).toHaveBeenCalledOnce();
  });

  it("keeps one copy of a staged row when the drain's delete fails for good", async () => {
    const bank = documentBank();
    const deletePendingMemories = vi
      .fn<AgentStore["deletePendingMemories"]>()
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValue(undefined);
    const deps = observerDeps({
      provider: routedProvider(),
      memory: bank.memory,
      store: { deletePendingMemories },
    });

    const first = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });
    const second = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(first).toMatchObject({ drained: { drained: 0 } });
    expect(second).toMatchObject({ drained: { drained: 1 } });
    const staged = [...bank.documents.values()].filter(
      (d) => d.content === "Prefers tea over coffee",
    );
    expect(staged).toHaveLength(1);
  });

  it("counts as drained only the rows its retain read, not one another fire drained since", async () => {
    const other: PendingMemory = { ...expectDefined(PENDING[0], "pending row"), id: "pending-2" };
    const getPendingMemories = vi
      .fn<AgentStore["getPendingMemories"]>()
      // The batch, then its classification, read both rows.
      .mockResolvedValueOnce([...PENDING, other])
      .mockResolvedValueOnce([...PENDING, other])
      // By the retain, another fire's drain has deleted `pending-2`.
      .mockResolvedValue(PENDING);
    const deps = observerDeps({ provider: routedProvider(), store: { getPendingMemories } });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({ drained: { drained: 1, byNetwork: { bank: 1 } } });
  });

  it("deletes only the rows its retain returned, never a classified row it left out", async () => {
    const other: PendingMemory = { ...expectDefined(PENDING[0], "pending row"), id: "pending-2" };
    const getPendingMemories = vi
      .fn<AgentStore["getPendingMemories"]>()
      .mockResolvedValueOnce([...PENDING, other])
      .mockResolvedValueOnce([...PENDING, other])
      .mockResolvedValue(PENDING);
    const deps = observerDeps({ provider: routedProvider(), store: { getPendingMemories } });

    await fire(exhaustedRetriesStep(), deps, { triggeredBy: "idle", runId: "run-1" });

    expect(deps.agentStore.deletePendingMemories).toHaveBeenCalledOnce();
    expect(deps.agentStore.deletePendingMemories).toHaveBeenCalledWith(expect.anything(), [
      "pending-1",
    ]);
  });

  it("propagates a failure that did not come from a step with exhausted retries", async () => {
    // `/reflect` runs the Observer through a harness with no retries; its
    // caller surfaces the error to the user instead of reporting zeros.
    const deps = observerDeps({ provider: routedProvider({ corrections: UNAVAILABLE }) });

    await expect(fire(syncStep, deps, { triggeredBy: "idle", runId: "run-1" })).rejects.toThrow(
      "extraction_unavailable",
    );
    expect(deps.memory.retainBatch).not.toHaveBeenCalled();
  });
});

describe("runObserver corrections by turn", () => {
  const SECOND_TURN: OpenTurn = {
    observationId: "obs-2",
    cursor: "cursor-2",
    status: "pending",
    firstMessageId: "msg-9",
    attempts: 0,
  };

  it("counts a failure the turn caused on its row, keeps the phase, and stops at that turn", async () => {
    const step = exhaustedRetriesStep();
    const deps = observerDeps({
      provider: routedProvider({ corrections: UNPARSEABLE_CORRECTIONS }),
      store: { listOpenTurns: plan([PLANNED_TURN, SECOND_TURN]) },
    });

    const result = await fire(step, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(result).toMatchObject({ status: "processed", failedPhases: [] });
    expect(deps.agentStore.recordTurnAttempt).toHaveBeenCalledWith(expect.anything(), {
      id: "obs-1",
      from: "pending",
      seen: 0,
      failure: { kind: "parse", message: expect.any(String) },
      giveUp: false,
    });
    expect(deps.agentStore.transitionPendingTurn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "obs-1" }),
    );
    expect(step.ids).toContain("observeCorrectionTurn:obs-1");
    expect(step.ids).not.toContain("observeCorrectionTurn:obs-2");
  });

  it("keeps the fire's later phases when discovery fails after its retries", async () => {
    const deps = observerDeps({
      provider: routedProvider(),
      store: {
        listUndiscoveredTurns: vi.fn(async (_tx, { phase }) => {
          if (phase === "corrections") throw new Error("connection reset");
          return [];
        }),
      },
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({
      status: "processed",
      corrections: { extracted: 0, reinforced: 0 },
      memories: { extracted: 1 },
      drained: { drained: 1 },
      failedPhases: ["corrections"],
    });
    expect(deps.agentStore.recordEvolutionEvent).toHaveBeenCalledOnce();
  });

  /** Two planned turns; the first reinforces, the second's step fails as `failSecond` does. */
  function twoTurnFire(opts: {
    failSecond: "unavailable" | "database";
    planAttempts: number;
    recordTurnAttempt?: AgentStore["recordTurnAttempt"];
  }) {
    const reinforce = {
      corrections: [
        {
          action: "reinforce",
          matchedExistingRuleId: "R1",
          rule: "Be concise",
          category: "style",
          reasoning: "again",
          evidence: "Berlin",
        },
      ],
    };
    const routed = routedProvider({ corrections: reinforce });
    let correctionCalls = 0;
    const provider = mockProvider({
      chat: vi.fn(async (params: ChatParams) => {
        const correcting = params.system.includes("behavioral correction extractor");
        if (correcting && opts.failSecond === "unavailable" && ++correctionCalls > 1) {
          throw UNAVAILABLE;
        }
        return routed.chat(params);
      }),
    });
    const second = { ...SECOND_TURN, attempts: opts.planAttempts };
    const step = exhaustedRetriesStep();
    const deps = observerDeps({
      provider,
      store: {
        getCorrections: vi.fn().mockResolvedValue(RULES),
        listOpenTurns: plan([PLANNED_TURN, second]),
        // The live rows' count differs from the plan's: the walk's attempt
        // must be guarded on the plan's.
        ...turnRows(7),
        // Each turn's rows are `HISTORY`, on the cursor asked for; the second
        // turn's read fails when its database read is to fail.
        listTurnMessages: vi
          .fn()
          .mockImplementation((_tx, _conversationId, cursors: ReadonlyArray<string>) => {
            if (opts.failSecond === "database" && cursors[0] === second.cursor) {
              return Promise.reject(new Error("connection reset"));
            }
            return Promise.resolve(
              HISTORY.map((m, i) => ({
                ...m,
                id: `msg-${i}`,
                cursor: expectDefined(cursors[0], "cursor"),
              })),
            );
          }),
        ...(opts.recordTurnAttempt !== undefined && { recordTurnAttempt: opts.recordTurnAttempt }),
      },
    });
    return { step, deps };
  }

  it("keeps the turns applied before a turn's step fails for good, and counts that turn on the plan's count", async () => {
    const { step, deps } = twoTurnFire({ failSecond: "database", planAttempts: 0 });

    const result = await fire(step, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(result).toMatchObject({
      status: "processed",
      corrections: { reinforced: 1 },
      memories: { extracted: 1 },
      failedPhases: ["corrections"],
    });
    expect(step.ids).toContain("recordObservationAttempt:obs-2");
    expect(deps.agentStore.recordTurnAttempt).toHaveBeenCalledWith(expect.anything(), {
      id: "obs-2",
      from: "pending",
      seen: 0,
      failure: { kind: "exhausted", message: "observeCorrectionTurn: internal" },
      giveUp: false,
    });
  });

  it("leaves a turn whose extraction call was unavailable pending, uncounted", async () => {
    const { step, deps } = twoTurnFire({ failSecond: "unavailable", planAttempts: 0 });

    const result = await fire(step, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(result).toMatchObject({ corrections: { reinforced: 1 }, failedPhases: ["corrections"] });
    expect(step.ids).not.toContain("recordObservationAttempt:obs-2");
    expect(deps.agentStore.recordTurnAttempt).not.toHaveBeenCalled();
  });

  it("gives a turn up once its steps have failed for good on three fires", async () => {
    const { deps } = twoTurnFire({ failSecond: "database", planAttempts: 2 });

    await fire(exhaustedRetriesStep(), deps, { triggeredBy: "idle", runId: "run-1" });

    expect(deps.agentStore.recordTurnAttempt).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: "obs-2", seen: 2, giveUp: true }),
    );
  });

  it("still runs the fire's later phases when counting the failed turn fails for good", async () => {
    const { step, deps } = twoTurnFire({
      failSecond: "database",
      planAttempts: 0,
      recordTurnAttempt: vi.fn().mockRejectedValue(new Error("connection reset")),
    });

    const result = await fire(step, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(result).toMatchObject({
      status: "processed",
      corrections: { reinforced: 1 },
      memories: { extracted: 1 },
      drained: { drained: 1 },
      failedPhases: ["corrections"],
    });
  });
  it("observes the turns in plan order, each in a step of its own", async () => {
    const step = exhaustedRetriesStep();
    const deps = observerDeps({
      provider: routedProvider(),
      store: { listOpenTurns: plan([PLANNED_TURN, SECOND_TURN]) },
    });

    await fire(step, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(step.ids.filter((id) => id.startsWith("observeCorrectionTurn:"))).toEqual([
      "observeCorrectionTurn:obs-1",
      "observeCorrectionTurn:obs-2",
    ]);
  });

  it("plans at most three turns for `/reflect`, which the user waits on", async () => {
    const open = (phase: string): OpenTurn[] =>
      Array.from({ length: 5 }, (_, i) => ({
        observationId: `${phase}-${i}`,
        cursor: `cursor-${i}`,
        status: "pending",
        firstMessageId: `msg-${i}`,
        attempts: 0,
      }));
    const step = exhaustedRetriesStep();
    const deps = observerDeps({
      provider: routedProvider(),
      store: { listOpenTurns: plan(open("obs"), open("mem")) },
    });

    await fire(step, deps, { triggeredBy: "manual", runId: "run-1" });

    expect(step.ids.filter((id) => id.startsWith("observeCorrectionTurn:"))).toHaveLength(3);
    expect(step.ids.filter((id) => id.startsWith("observeMemoryTurn:"))).toHaveLength(3);
  });

  it("applies nothing and calls no model when no turn is pending", async () => {
    const provider = routedProvider();
    const deps = observerDeps({
      provider,
      store: { listOpenTurns: plan([]) },
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({ corrections: { extracted: 0, consolidationNeeded: false } });
    const prompts = vi.mocked(provider.chat).mock.calls.map(([p]) => p.system);
    expect(prompts.some((s) => s.includes("behavioral correction extractor"))).toBe(false);
  });
});

describe("runObserver memories by turn", () => {
  it("stores each turn's extraction with the run and the profile it ran under", async () => {
    const deps = observerDeps({ provider: routedProvider() });

    await fire(exhaustedRetriesStep(), deps, { triggeredBy: "idle", runId: "run-7" });

    expect(deps.agentStore.transitionPendingTurn).toHaveBeenCalledWith(expect.anything(), {
      id: "mem-1",
      to: {
        status: "extracted",
        extraction: {
          phase: "memories",
          runId: "run-7",
          profileId: "profile-1",
          seesUserRules: true,
          items: [expect.objectContaining({ fact: "Lives in Berlin" })],
          dropped: { noEvidence: 0 },
        },
      },
    });
    expect(deps.memory.retainBatch).toHaveBeenCalledWith("user-1", [
      expect.objectContaining({ documentId: "observer:turn:cursor-1:0" }),
    ]);
  });

  it("counts an extracted turn whose step fails for good on the plan's status and count", async () => {
    const extracted: OpenTurn = { ...MEMORY_TURN, status: "extracted", attempts: 1 };
    const rows = turnRows(1);
    await rows.transitionPendingTurn(FAKE_TX, {
      id: extracted.observationId,
      to: {
        status: "extracted",
        extraction: {
          phase: "memories",
          runId: "run-0",
          profileId: "profile-1",
          seesUserRules: true,
          items: [],
          dropped: { noEvidence: 0 },
        },
      },
    });
    const step = exhaustedRetriesStep();
    const deps = observerDeps({
      provider: routedProvider(),
      store: {
        listOpenTurns: plan([], [extracted]),
        ...rows,
        transitionExtractedTurn: vi.fn().mockRejectedValue(new Error("connection reset")),
      },
    });

    const result = await fire(step, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(result).toMatchObject({ failedPhases: ["memories"] });
    expect(step.ids).toContain("recordObservationAttempt:mem-1");
    expect(deps.agentStore.recordTurnAttempt).toHaveBeenCalledWith(expect.anything(), {
      id: "mem-1",
      from: "extracted",
      seen: 1,
      failure: { kind: "exhausted", message: "observeMemoryTurn: internal" },
      giveUp: false,
    });
  });

  it("walks on past a held turn, and counts the turns it held", async () => {
    const second: OpenTurn = { ...MEMORY_TURN, observationId: "mem-2", cursor: "cursor-2" };
    const deps = observerDeps({
      provider: routedProvider(),
      store: {
        getProfile: vi.fn(async (tx: Parameters<AgentStore["getProfile"]>[0], id: string) => {
          const profile = expectDefined(await mockAgentStore().getProfile(tx, id), "profile");
          return { ...profile, memoryScope: { compartments: ["misc"], trust: ["any" as const] } };
        }),
        getMemoryRules: vi
          .fn()
          .mockResolvedValue([
            { rule: "Don't save my health.", profileId: null, fromUser: true, origin: null },
          ]),
        listOpenTurns: plan([], [MEMORY_TURN, second]),
      },
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    // Held turns wait for a rule to change: they are no call, nothing left and no follow-up.
    expect(result).toMatchObject({
      memories: { extracted: 0, skippedForUnseenRules: 2 },
      turns: { memories: { remaining: 0, modelCalls: 0 } },
      followUp: "none",
    });
    expect(deps.agentStore.transitionPendingTurn).toHaveBeenCalledTimes(2);
    expect(deps.agentStore.transitionPendingTurn).toHaveBeenCalledWith(expect.anything(), {
      id: "mem-2",
      to: { status: "held" },
    });
  });

  it("records the conversation's message count with the fire", async () => {
    const deps = observerDeps({
      provider: routedProvider(),
      store: {
        getConversationStats: vi.fn().mockResolvedValue({
          createdAt: new Date(),
          messageCount: 12,
          lastMessageAt: new Date(),
        }),
      },
    });

    await fire(exhaustedRetriesStep(), deps, { triggeredBy: "idle", runId: "run-1" });

    expect(recordedPayload(deps)).toMatchObject({ messageCount: 12 });
  });
});

describe("runObserver with nothing new", () => {
  function quietStore(overrides: Partial<AgentStore> = {}): Partial<AgentStore> {
    return {
      listOpenTurns: plan([], []),
      getPendingMemories: vi.fn().mockResolvedValue([]),
      ...overrides,
    };
  }

  it("writes no row and calls no model when no turn is planned and nothing is staged", async () => {
    const provider = routedProvider();
    const deps = observerDeps({ provider, store: quietStore() });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "manual",
      runId: "run-1",
    });

    expect(result).toEqual({ status: "skipped", reason: "nothing_new" });
    expect(deps.agentStore.recordEvolutionEvent).not.toHaveBeenCalled();
    expect(provider.chat).not.toHaveBeenCalled();
  });

  it("plans the same steps on every invocation of a quiet fire", async () => {
    const first = exhaustedRetriesStep();
    const second = exhaustedRetriesStep();
    const deps = observerDeps({ provider: routedProvider(), store: quietStore() });

    await fire(first, deps, { triggeredBy: "idle", runId: "run-1" });
    await fire(second, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(second.ids).toEqual(first.ids);
    expect(first.ids).not.toContain("recordObserverEvent");
  });

  it("writes a row when only a staged row is drained", async () => {
    const deps = observerDeps({
      provider: routedProvider(),
      store: quietStore({ getPendingMemories: vi.fn().mockResolvedValue(PENDING) }),
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({ status: "processed", drained: { drained: 1 } });
    expect(deps.agentStore.recordEvolutionEvent).toHaveBeenCalledOnce();
  });

  it("writes a row when a phase failed with nothing planned", async () => {
    const deps = observerDeps({
      provider: routedProvider(),
      store: quietStore({
        listUndiscoveredTurns: vi.fn().mockRejectedValue(new Error("connection reset")),
      }),
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({
      status: "processed",
      failedPhases: ["corrections", "memories"],
    });
  });
});

describe("runObserver phase outcomes", () => {
  it("records no failed phase on a fire where every phase completes", async () => {
    const deps = observerDeps({ provider: routedProvider() });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({ status: "processed", failedPhases: [] });
    expect(recordedPayload(deps)).toMatchObject({ failedPhases: [] });
  });

  it("records a failed correction extraction", async () => {
    const deps = observerDeps({
      provider: routedProvider({ corrections: UNAVAILABLE }),
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({ failedPhases: ["corrections"] });
    expect(recordedPayload(deps)).toMatchObject({ failedPhases: ["corrections"] });
  });

  it("records each later phase that fails, in run order", async () => {
    const retainBatch = vi
      .fn<MemoryProvider["retainBatch"]>()
      .mockRejectedValueOnce(new Error("hindsight unavailable"))
      .mockResolvedValue(undefined);
    const deps = observerDeps({
      provider: routedProvider({ consolidation: { groups: "not-an-array" } }),
      store: {
        getCorrections: vi.fn().mockResolvedValue(RULES),
        countLiveLearnedRules: vi.fn().mockResolvedValue(21),
        deletePendingMemories: vi.fn().mockRejectedValue(new Error("connection reset")),
      },
      memory: { retainBatch },
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({
      corrections: { consolidationNeeded: true },
      failedPhases: ["consolidation", "memories", "drain"],
    });
    expect(recordedPayload(deps)).toMatchObject({
      failedPhases: ["consolidation", "memories", "drain"],
    });
  });
});

describe("runObserver follow-ups", () => {
  /** `n` open turns in each phase. */
  const backlog = (n: number) => {
    const turns = (phase: string) =>
      Array.from({ length: n }, (_, i) => ({ ...PLANNED_TURN, observationId: `${phase}-${i}` }));
    return plan(turns("corrections"), turns("memories"));
  };

  async function fireOver(store: Partial<AgentStore>, chain = 0) {
    const deps = observerDeps({ provider: routedProvider(), store });
    const send = vi.fn(async () => {});
    const result = await fire(
      exhaustedRetriesStep(),
      deps,
      { triggeredBy: "follow_up", runId: "run-1", chain },
      send,
    );
    return { deps, send, result };
  }

  it("asks for the next fire once its audit row says how many turns are left", async () => {
    const { deps, send } = await fireOver({ listOpenTurns: backlog(13) });

    expect(recordedPayload(deps)).toMatchObject({
      turns: {
        corrections: { remaining: 3, modelCalls: 10 },
        memories: { remaining: 3, modelCalls: 10 },
      },
      followUp: "immediate",
    });
    expect(deps.agentStore.recordEvolutionEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ runId: "run-1" }),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith({
      name: "observer/backlog",
      id: "observer-follow-up:run-1",
      data: { conversationId: "conv-1", chain: 1 },
    });
    const [recorded] = vi.mocked(deps.agentStore.recordEvolutionEvent).mock.invocationCallOrder;
    const [sent] = send.mock.invocationCallOrder;
    expect(expectDefined(recorded, "audit row")).toBeLessThan(expectDefined(sent, "send"));
  });

  it("stops at the chain's budget, with the turns left in the audit row and the log", async () => {
    const warn = vi.spyOn(logger, "warn");

    const { deps, send } = await fireOver({ listOpenTurns: backlog(13) }, 20);

    expect(send).not.toHaveBeenCalled();
    expect(recordedPayload(deps)).toMatchObject({
      turns: { memories: { remaining: 3 } },
      followUp: "chain_budget",
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ correctionsRemaining: 3, memoriesRemaining: 3, chain: 20 }),
      expect.stringContaining("chain budget spent"),
    );
    warn.mockRestore();
  });

  it("calls no model on a spent daily budget, and records and logs the turns that wait", async () => {
    const warn = vi.spyOn(logger, "warn");

    const { deps, send, result } = await fireOver({
      listOpenTurns: backlog(13),
      getPendingMemories: vi.fn().mockResolvedValue([]),
      listFireCalls: vi.fn().mockResolvedValue([{ createdAt: new Date(), modelCalls: 400 }]),
    });

    expect(result).toMatchObject({ status: "processed", followUp: "daily_budget" });
    expect(recordedPayload(deps)).toMatchObject({
      turns: {
        corrections: { remaining: 13, modelCalls: 0 },
        memories: { remaining: 13, modelCalls: 0 },
      },
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "observer/backlog-delayed" }),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ memoriesRemaining: 13 }),
      expect.stringContaining("daily budget spent"),
    );
    warn.mockRestore();
  });
});

describe("runObserver results", () => {
  it.each([
    ["conversation_not_found", { getConversation: vi.fn().mockResolvedValue(undefined) }],
    ["profile_not_found", { getProfile: vi.fn().mockResolvedValue(undefined) }],
  ] as const)("skips with %s, calling no model and writing no row", async (reason, store) => {
    const provider = routedProvider();
    const deps = observerDeps({ provider, store });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toEqual({ status: "skipped", reason });
    expect(provider.chat).not.toHaveBeenCalled();
    expect(deps.agentStore.recordEvolutionEvent).not.toHaveBeenCalled();
  });

  it.each(["evo-a", "evo-b"])(
    "returns the audit row's id %s with the outcome it recorded",
    async (eventId) => {
      const deps = observerDeps({
        provider: routedProvider(),
        store: { recordEvolutionEvent: vi.fn().mockResolvedValue({ id: eventId }) },
      });

      const result = await fire(exhaustedRetriesStep(), deps, {
        triggeredBy: "idle",
        runId: "run-1",
      });

      const outcome = {
        corrections: NO_CORRECTIONS,
        consolidation: null,
        memories: { extracted: 1, byNetwork: { bank: 1 }, skippedForUnseenRules: 0 },
        drained: {
          drained: 1,
          byNetwork: { bank: 1 },
          withheld: 0,
          deferredToFirstParty: 0,
          unclassified: 0,
        },
        failedPhases: [],
        turns: {
          corrections: { remaining: 0, modelCalls: 1 },
          memories: { remaining: 0, modelCalls: 1 },
        },
        followUp: "none",
      };
      expect(result).toEqual({
        status: "processed",
        conversationId: "conv-1",
        eventId,
        ...outcome,
      });
      expect(recordedPayload(deps)).toMatchObject(outcome);
    },
  );

  it("consolidates once the learned rules pass the threshold, and returns what it merged", async () => {
    const step = exhaustedRetriesStep();
    const deps = observerDeps({
      provider: routedProvider({
        consolidation: {
          groups: [{ originalIds: ["R1", "R2"], mergedRule: "Keep it short", category: "style" }],
        },
      }),
      store: {
        getCorrections: vi.fn().mockResolvedValue(RULES),
        countLiveLearnedRules: vi.fn().mockResolvedValue(21),
      },
    });

    const result = await fire(step, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(step.ids).toContain("consolidateCorrectionRules");
    expect(deps.agentStore.replaceRules).toHaveBeenCalledOnce();
    expect(deps.agentStore.replaceRules).toHaveBeenCalledWith(expect.anything(), {
      oldIds: ["rule-a", "rule-b"],
      newRule: expect.objectContaining({ rule: "Keep it short", category: "style" }),
    });
    expect(result).toMatchObject({
      status: "processed",
      corrections: { consolidationNeeded: true },
      consolidation: { mergedGroups: 1, rulesRemoved: 1 },
      failedPhases: [],
    });
    expect(recordedPayload(deps)).toMatchObject({
      consolidation: { mergedGroups: 1, rulesRemoved: 1 },
    });
  });
});

describe("runObserver rules", () => {
  const HEALTH_RULE = "Don't save anything about my health.";
  const USER_HEALTH_RULE: MemoryRule = {
    rule: HEALTH_RULE,
    profileId: null,
    fromUser: true,
    origin: null,
  };

  function promptsOf(provider: LlmProvider, marker: string): string[] {
    return vi
      .mocked(provider.chat)
      .mock.calls.map(([params]) => params.system)
      .filter((system) => system.includes(marker));
  }

  /** The default profile, made third-party: its trust admits no first-party memory. */
  function thirdPartyProfile() {
    return vi.fn(async (tx: Parameters<AgentStore["getProfile"]>[0], id: string) => {
      const profile = expectDefined(await mockAgentStore().getProfile(tx, id), "profile");
      return { ...profile, memoryScope: { compartments: ["misc"], trust: ["any" as const] } };
    });
  }

  it("reads the instruction rules of the conversation's user for correction extraction", async () => {
    const deps = observerDeps({ provider: routedProvider() });

    await fire(exhaustedRetriesStep(), deps, { triggeredBy: "idle", runId: "run-1" });

    expect(deps.agentStore.getInstructionRules).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        profileId: "profile-1",
        userId: "user-1",
        seesUserRules: true,
      }),
    );
  });

  it("extracts memories under the memory rules the conversation's profile sees", async () => {
    const provider = routedProvider();
    const deps = observerDeps({
      provider,
      store: { getMemoryRules: vi.fn().mockResolvedValue([USER_HEALTH_RULE]) },
    });

    await fire(exhaustedRetriesStep(), deps, { triggeredBy: "idle", runId: "run-1" });

    expect(deps.agentStore.getMemoryRules).toHaveBeenCalledWith(expect.anything(), {
      profileIds: ["profile-1"],
      userId: "user-1",
    });
    const [extraction] = promptsOf(provider, "memory extraction engine");
    expect(extraction).toContain(`- ${HEALTH_RULE}`);
  });

  it("shows a third-party profile's model none of the user's rules, and stores nothing they bind", async () => {
    const provider = routedProvider({
      classification: { network: "bank", compartment: "health", trust: "first-party" },
    });
    const deps = observerDeps({
      provider,
      store: {
        getProfile: thirdPartyProfile(),
        getInstructionRules: vi
          .fn()
          .mockResolvedValue([{ ...RULES[0], id: "mine", rule: "No bullet points" }]),
        getMemoryRules: vi.fn().mockResolvedValue([USER_HEALTH_RULE]),
      },
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(deps.agentStore.getInstructionRules).not.toHaveBeenCalled();
    const prompts = vi.mocked(provider.chat).mock.calls.map(([params]) => params.system);
    expect(prompts.join("\n")).not.toContain(HEALTH_RULE);
    expect(prompts.join("\n")).not.toContain("No bullet points");
    expect(promptsOf(provider, "memory extraction engine")).toEqual([]);
    expect(deps.memory.retainBatch).not.toHaveBeenCalled();
    expect(deps.agentStore.deletePendingMemories).not.toHaveBeenCalled();
    const deferral = {
      memories: { extracted: 0, skippedForUnseenRules: 1 },
      drained: { drained: 0, withheld: 0, deferredToFirstParty: 1 },
    };
    expect(result).toMatchObject(deferral);
    expect(recordedPayload(deps)).toMatchObject(deferral);
  });

  it("records no deferral on a first-party fire", async () => {
    const deps = observerDeps({
      provider: routedProvider(),
      store: { getMemoryRules: vi.fn().mockResolvedValue([USER_HEALTH_RULE]) },
    });

    await fire(exhaustedRetriesStep(), deps, { triggeredBy: "idle", runId: "run-1" });

    expect(recordedPayload(deps)).toMatchObject({
      memories: { skippedForUnseenRules: 0 },
      drained: { deferredToFirstParty: 0 },
    });
  });

  it("withholds a staged row a memory rule forbids, deleting it unretained and counting it", async () => {
    const deps = observerDeps({
      provider: routedProvider({
        classification: {
          network: "bank",
          compartment: "health",
          trust: "first-party",
          withhold: true,
        },
      }),
      store: { getMemoryRules: vi.fn().mockResolvedValue([USER_HEALTH_RULE]) },
    });
    const step = exhaustedRetriesStep();

    const result = await fire(step, deps, { triggeredBy: "idle", runId: "run-1" });

    expect(result).toMatchObject({ drained: { drained: 0, byNetwork: {}, withheld: 1 } });
    expect(step.ids).not.toContain("retainPendingMemoryBatch");
    expect(deps.memory.retainBatch).toHaveBeenCalledOnce();
    expect(deps.agentStore.deletePendingMemories).toHaveBeenCalledWith(expect.anything(), [
      "pending-1",
    ]);
    expect(recordedPayload(deps)).toMatchObject({ drained: { drained: 0, withheld: 1 } });
  });

  it("counts the rows an outage left unclassified, and keeps them", async () => {
    const deps = observerDeps({ provider: routedProvider({ classification: UNAVAILABLE }) });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    const left = { drained: { drained: 0, withheld: 0, unclassified: 1 } };
    expect(result).toMatchObject(left);
    expect(recordedPayload(deps)).toMatchObject(left);
    expect(deps.agentStore.deletePendingMemories).not.toHaveBeenCalled();
  });

  it("classifies on a third-party fire only what its own profile staged", async () => {
    const own = { ...expectDefined(PENDING[0], "row"), id: "pending-own" };
    const other = { ...own, id: "pending-other", profileId: "profile-main" };
    const rows = [other, own];
    const deps = observerDeps({
      provider: routedProvider(),
      store: {
        getProfile: thirdPartyProfile(),
        getPendingMemories: vi.fn(async (_tx, _userId, _limit, filter) =>
          rows.filter(
            (r) =>
              (filter?.stagedBy === undefined || r.profileId === filter.stagedBy) &&
              (filter?.ids === undefined || filter.ids.includes(r.id)),
          ),
        ),
        countPendingMemories: vi.fn(async (_tx, _userId, filter) =>
          filter?.stagedBy === undefined ? 2 : 1,
        ),
      },
    });

    const result = await fire(exhaustedRetriesStep(), deps, {
      triggeredBy: "idle",
      runId: "run-1",
    });

    expect(result).toMatchObject({
      drained: { drained: 1, withheld: 0, deferredToFirstParty: 1 },
    });
    const retained = vi.mocked(deps.memory.retainBatch).mock.calls.flatMap(([, items]) => items);
    expect(retained.map((i) => i.documentId)).toContain("pending-own");
    expect(retained.map((i) => i.documentId)).not.toContain("pending-other");
  });
});

describe("runObserver duration", () => {
  it("records the whole fire's duration, from its first step to its audit row", async () => {
    const callMs = 30_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-27T12:00:00Z"));
    const routed = routedProvider();
    const chat = vi.fn(async (params: ChatParams) => {
      vi.setSystemTime(Date.now() + callMs);
      return routed.chat(params);
    });
    const deps = observerDeps({ provider: { ...routed, chat } });

    await fire(exhaustedRetriesStep(), deps, { triggeredBy: "idle", runId: "run-1" });

    expect(chat).toHaveBeenCalled();
    expect(recordedPayload(deps)).toMatchObject({ durationMs: chat.mock.calls.length * callMs });
  });
});
