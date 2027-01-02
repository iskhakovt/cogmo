import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import { mockAgentStore, mockProvider } from "../../test/factories.js";
import type { CustomCompartment, MemoryRule, PendingMemory } from "../store/index.js";
import {
  buildRetainItems,
  type ClassifiedRow,
  classifyPendingIds,
  classifyPendingMemories,
  type DrainPendingDeps,
  drainPendingMemories,
  loadPendingBatch,
  type ObserverFire,
  retainClassifiedPending,
} from "./drain-pending-memories.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

function pending(overrides: Partial<PendingMemory> = {}): PendingMemory {
  return {
    id: "pm-1",
    content: "homelab IP is 10.0.10.10",
    context: null,
    source: "live_retain",
    profileId: "profile-1",
    origin: { kind: "unclassed" },
    skillName: null,
    createdAt: new Date("2026-05-06T10:00:00Z"),
    ...overrides,
  };
}

const FIRE: ObserverFire = {
  conversationId: "conv-1",
  userId: "user-1",
  profileId: "profile-1",
  seesUserRules: true,
};

/** The store's pending-row read over `rows`. */
function pendingStore(rows: ReadonlyArray<PendingMemory>) {
  return {
    getPendingMemories: vi.fn(async (_tx: unknown, _userId: string, ids?: ReadonlyArray<string>) =>
      rows.filter((r) => ids === undefined || ids.includes(r.id)),
    ),
  };
}

function mockDeps(
  pendingRows: PendingMemory[],
  classifierResponses: Array<{
    network: string;
    compartment: string;
    trust: string;
    withhold?: boolean;
  }>,
  memoryRules: ReadonlyArray<MemoryRule> = [],
  seesUserRules = true,
): DrainPendingDeps {
  let callIndex = 0;
  const provider = mockProvider({
    chat: vi.fn().mockImplementation(() => {
      const next = classifierResponses[callIndex++];
      if (!next) throw new Error("classifier called more times than mocked");
      return Promise.resolve({
        content: [{ type: "text", text: JSON.stringify(next) }],
        stopReason: "end_turn",
        model: "mock",
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    }),
  });

  return {
    provider,
    model: "test-model",
    runInTx: fakeRunInTx,
    memory: { retainBatch: vi.fn().mockResolvedValue(undefined) },
    store: {
      getProfile: vi.fn().mockResolvedValue(undefined),
      listProfileClasses: vi.fn().mockResolvedValue([]),
      ...pendingStore(pendingRows),
      deletePendingMemories: vi.fn().mockResolvedValue(undefined),
      // What the store returns: global rules and those of the profiles asked about.
      getMemoryRules: vi.fn(
        async (_tx: unknown, scope: { profileIds: ReadonlyArray<string>; userId: string }) =>
          memoryRules.filter((r) => r.profileId === null || scope.profileIds.includes(r.profileId)),
      ),
    },
    customCompartments: [],
    fire: { ...FIRE, seesUserRules },
  };
}

const HEALTH_RULE = "Don't save anything about my health.";

function memoryRule(rule: string, overrides: Partial<MemoryRule> = {}): MemoryRule {
  return { rule, profileId: null, fromUser: true, origin: null, ...overrides };
}

function systemPrompts(deps: DrainPendingDeps): string[] {
  return vi.mocked(deps.provider.chat).mock.calls.map(([params]) => params.system);
}

describe("drainPendingMemories — memory rules", () => {
  it("withholds a row a rule forbids: deleted without a retain, counted and logged", async () => {
    const rows = [
      pending({ id: "pm-health", content: "takes metformin" }),
      pending({ id: "pm-ip", content: "homelab IP is 10.0.10.10" }),
    ];
    const deps = mockDeps(
      rows,
      [
        { network: "bank", compartment: "health", trust: "first-party", withhold: true },
        { network: "world", compartment: "technical", trust: "first-party", withhold: false },
      ],
      [memoryRule(HEALTH_RULE)],
    );
    const info = vi.spyOn(logger, "info");

    const result = await drainPendingMemories(deps);

    expect(result).toEqual({
      drained: 1,
      byNetwork: { world: 1 },
      withheld: 1,
      deferredToFirstParty: 0,
      unclassified: 0,
    });
    const items = expectDefined(vi.mocked(deps.memory.retainBatch).mock.calls[0], "retain")[1];
    expect(items.map((i) => i.documentId)).toEqual(["pm-ip"]);
    expect(deps.store.deletePendingMemories).toHaveBeenCalledWith(expect.anything(), [
      "pm-ip",
      "pm-health",
    ]);
    const withheldLogs = info.mock.calls.filter(([, msg]) => String(msg).includes("withheld"));
    expect(withheldLogs).toEqual([
      [
        { pendingId: "pm-health", source: "live_retain", memoryRules: [HEALTH_RULE] },
        expect.any(String),
      ],
    ]);
    expect(JSON.stringify(withheldLogs)).not.toContain("metformin");
    info.mockRestore();
  });

  it("deletes the rows without a retain when every row is withheld", async () => {
    const deps = mockDeps(
      [pending({ id: "pm-health", content: "takes metformin" })],
      [{ network: "bank", compartment: "health", trust: "first-party", withhold: true }],
      [memoryRule(HEALTH_RULE)],
    );

    const result = await drainPendingMemories(deps);

    expect(result).toEqual({
      drained: 0,
      byNetwork: {},
      withheld: 1,
      deferredToFirstParty: 0,
      unclassified: 0,
    });
    expect(deps.memory.retainBatch).not.toHaveBeenCalled();
    expect(deps.store.deletePendingMemories).toHaveBeenCalledWith(expect.anything(), ["pm-health"]);
  });

  it("lists the rules each row's staging profile sees, from one read a step", async () => {
    const rows = [
      pending({ id: "pm-1", profileId: "profile-a", source: "skill", skillName: "notes" }),
      pending({ id: "pm-2", profileId: "profile-b" }),
      pending({ id: "pm-3", profileId: null }),
      pending({ id: "pm-4", profileId: "profile-a" }),
    ];
    const answer = { network: "world", compartment: "technical", trust: "first-party" };
    const deps = mockDeps(
      rows,
      [{ ...answer, withhold: false }, answer, answer, { ...answer, withhold: false }],
      [memoryRule(HEALTH_RULE, { profileId: "profile-a" })],
    );

    const result = await drainPendingMemories(deps);

    expect(result.drained).toBe(4);
    const scope = { profileIds: ["profile-a", "profile-b"], userId: "user-1" };
    expect(vi.mocked(deps.store.getMemoryRules).mock.calls.map(([, s]) => s)).toEqual([
      scope,
      scope,
    ]);
    expect(systemPrompts(deps).map((s) => s.includes(HEALTH_RULE))).toEqual([
      true,
      false,
      false,
      true,
    ]);
  });

  it("passes a migration row under no rule", async () => {
    const deps = mockDeps(
      [pending({ id: "pm-1", source: "migration" })],
      [{ network: "world", compartment: "technical", trust: "first-party" }],
      [memoryRule(HEALTH_RULE)],
    );

    const result = await drainPendingMemories(deps);

    expect(result).toEqual({
      drained: 1,
      byNetwork: { world: 1 },
      withheld: 0,
      deferredToFirstParty: 0,
      unclassified: 0,
    });
    expect(systemPrompts(deps)[0]).not.toContain("withhold");
  });

  describe("a third-party fire", () => {
    const answer = { network: "world", compartment: "technical", trust: "first-party" };

    it("classifies only rows its own profile staged, deferring the rest to a later fire", async () => {
      const rows = [
        pending({ id: "pm-other", profileId: "profile-b" }),
        pending({ id: "pm-migrated", profileId: null, source: "migration" }),
        pending({ id: "pm-own", profileId: "profile-1" }),
      ];
      const deps = mockDeps(
        rows,
        [{ ...answer, withhold: false }],
        [memoryRule("Never store passwords.", { fromUser: false })],
        false,
      );
      const warn = vi.spyOn(logger, "warn");

      const result = await drainPendingMemories(deps);

      expect(result).toEqual({
        drained: 1,
        byNetwork: { world: 1 },
        withheld: 0,
        deferredToFirstParty: 2,
        unclassified: 0,
      });
      expect(deps.provider.chat).toHaveBeenCalledOnce();
      expect(deps.store.deletePendingMemories).toHaveBeenCalledWith(expect.anything(), ["pm-own"]);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("defers its own rows when a user's rule it can't see binds them, without a warning", async () => {
      const deps = mockDeps(
        [pending({ id: "pm-own", profileId: "profile-1" })],
        [],
        [memoryRule(HEALTH_RULE, { profileId: "profile-1" })],
        false,
      );
      const warn = vi.spyOn(logger, "warn");

      const result = await drainPendingMemories(deps);

      expect(result).toEqual({
        drained: 0,
        byNetwork: {},
        withheld: 0,
        deferredToFirstParty: 1,
        unclassified: 0,
      });
      expect(deps.provider.chat).not.toHaveBeenCalled();
      expect(deps.store.deletePendingMemories).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("reads past more than a batch of deferred rows to one it may classify", async () => {
      const deferred = Array.from({ length: 150 }, (_, i) =>
        pending({ id: `pm-other-${i}`, profileId: "profile-b" }),
      );
      const deps = mockDeps([...deferred, pending({ id: "pm-own" })], [], [], false);

      const batch = await loadPendingBatch(deps.fire, 100, deps);

      expect(batch.pending.map((p) => p.id)).toEqual(["pm-own"]);
      expect(batch.deferredToFirstParty).toBe(150);
    });

    it("defers a row of another profile in a batch it was handed", async () => {
      const deps = mockDeps(
        [],
        [{ ...answer, withhold: false }],
        [memoryRule("Never store passwords.", { fromUser: false })],
        false,
      );

      const result = await classifyPendingMemories(
        [pending({ id: "pm-other", profileId: "profile-b" }), pending({ id: "pm-own" })],
        deps,
      );

      expect(result.deferredToFirstParty).toBe(1);
      expect(result.successful.map((r) => r.id)).toEqual(["pm-own"]);
    });
  });
});

describe("a learned memory rule of a restricted class", () => {
  const RULE = "Don't save sealed things.";
  const learned = memoryRule(RULE, {
    fromUser: false,
    origin: { kind: "class", name: "sealed" },
  });
  const answer = { network: "world", compartment: "technical", trust: "first-party" };
  const rows = [
    ...Array.from({ length: 150 }, (_, i) =>
      pending({ id: `pm-sealed-${i}`, profileId: "profile-sealed" }),
    ),
    pending({ id: "pm-migrated", profileId: "profile-sealed", source: "migration" }),
    pending({ id: "pm-own" }),
  ];

  /** A first-party fire of `profile-1`, of class `profileClass`, over rows a sealed profile staged too. */
  function fireOf(profileClass: string | null, over: ReadonlyArray<PendingMemory> = rows) {
    const deps = mockDeps(
      [...over],
      over.map(() => ({ ...answer, withhold: false })),
      [learned],
    );
    deps.store.listProfileClasses = vi
      .fn()
      .mockResolvedValue([{ name: "sealed", restricted: true }]);
    deps.store.getProfile = vi.fn(async (_tx: unknown, id: string) => ({
      ...expectDefined(await mockAgentStore().getProfile(FAKE_TX, id), "profile"),
      id,
      profileClass: id === "profile-sealed" ? "sealed" : profileClass,
    }));
    return deps;
  }

  it("leaves the rows it binds to a fire that may be shown it, past a batch of them", async () => {
    const deps = fireOf(null);

    const batch = await loadPendingBatch(deps.fire, 100, deps);

    expect(batch.pending.map((p) => p.id)).toEqual(["pm-migrated", "pm-own"]);
    expect(batch.deferredToFirstParty).toBe(150);
  });

  it("fills a batch with the oldest rows the fire may classify, and defers none beyond it", async () => {
    const own = [1, 2, 3].map((n) => pending({ id: `pm-${n}` }));
    const deps = fireOf(null, own);

    const batch = await loadPendingBatch(deps.fire, 2, deps);

    expect(batch.pending.map((p) => p.id)).toEqual(["pm-1", "pm-2"]);
    expect(batch.deferredToFirstParty).toBe(0);
  });

  it("is taken by a fire of its class, which classifies them under it", async () => {
    const two = [pending({ id: "pm-sealed", profileId: "profile-sealed" }), pending({})];
    const deps = fireOf("sealed", two);

    const result = await drainPendingMemories(deps);

    expect(result).toMatchObject({ drained: 2, deferredToFirstParty: 0 });
    expect(systemPrompts(deps).filter((p) => p.includes(RULE))).toHaveLength(2);
  });

  it.each([
    { access: "kept", taken: 9, deferred: 0 },
    { access: "lost while the first eight were classified", taken: 8, deferred: 1 },
  ])("is shown to the ninth row's call as the fire's access stands then: $access", async (c) => {
    const nine = [
      ...Array.from({ length: 8 }, (_, i) => pending({ id: `pm-${i}` })),
      pending({ id: "pm-sealed", profileId: "profile-sealed" }),
    ];
    const deps = fireOf("sealed", nine);
    const before = deps.store.getProfile;
    const after = fireOf(null, nine).store.getProfile;
    deps.store.getProfile = vi.fn((trx, id) =>
      (c.deferred > 0 && systemPrompts(deps).length >= 8 ? after : before)(trx, id),
    );

    const result = await classifyPendingMemories(nine, deps);

    expect(result.successful).toHaveLength(c.taken);
    expect(result.deferredToFirstParty).toBe(c.deferred);
    expect(systemPrompts(deps)[8]?.includes(RULE) ?? false).toBe(c.deferred === 0);
  });

  it("reaches no other model when the row was picked before the class was restricted", async () => {
    const two = [
      pending({ id: "pm-sealed", profileId: "profile-sealed" }),
      pending({ id: "pm-own" }),
    ];
    const deps = fireOf(null, two);

    const result = await classifyPendingMemories(two, deps);

    expect(result.successful.map((r) => r.id)).toEqual(["pm-own"]);
    expect(result.deferredToFirstParty).toBe(1);
    expect(systemPrompts(deps).join()).not.toContain(RULE);
  });
});

describe("drainPendingMemories", () => {
  it("returns zeros and skips work when nothing pending", async () => {
    const deps = mockDeps([], []);

    const result = await drainPendingMemories(deps);

    expect(result).toEqual({
      drained: 0,
      byNetwork: {},
      withheld: 0,
      deferredToFirstParty: 0,
      unclassified: 0,
    });
    expect(deps.memory.retainBatch).not.toHaveBeenCalled();
    expect(deps.store.deletePendingMemories).not.toHaveBeenCalled();
    expect(deps.provider.chat).not.toHaveBeenCalled();
  });

  it("classifies live retains and stamps source:live_retain in metadata", async () => {
    const rows = [pending({ id: "pm-1", content: "homelab IP is 10.0.10.10" })];
    const deps = mockDeps(rows, [
      { network: "world", compartment: "technical", trust: "first-party" },
    ]);

    const result = await drainPendingMemories(deps);

    expect(result.drained).toBe(1);
    expect(result.byNetwork).toEqual({ world: 1 });
    expect(deps.memory.retainBatch).toHaveBeenCalledWith("user-1", [
      {
        content: "homelab IP is 10.0.10.10",
        documentId: "pm-1",
        tags: ["network:world", "compartment:technical", "trust:first-party", "origin:unclassed"],
        metadata: { source: "live_retain" },
        observationScopes: "combined",
      },
    ]);
    expect(deps.store.deletePendingMemories).toHaveBeenCalledWith(expect.anything(), ["pm-1"]);
  });

  it("forwards context when present on the pending row", async () => {
    const rows = [
      pending({ id: "pm-1", content: "wife's birthday March 15", context: "while planning" }),
    ];
    const deps = mockDeps(rows, [
      { network: "bank", compartment: "personal", trust: "first-party" },
    ]);

    await drainPendingMemories(deps);

    expect(deps.memory.retainBatch).toHaveBeenCalledWith("user-1", [
      {
        content: "wife's birthday March 15",
        documentId: "pm-1",
        context: "while planning",
        tags: ["network:bank", "compartment:personal", "trust:first-party", "origin:unclassed"],
        metadata: { source: "live_retain" },
        observationScopes: "combined",
      },
    ]);
  });

  it("stamps source:migration in metadata for migration-sourced rows", async () => {
    const rows = [pending({ id: "pm-1", source: "migration" })];
    const deps = mockDeps(rows, [
      { network: "world", compartment: "technical", trust: "first-party" },
    ]);

    await drainPendingMemories(deps);

    expect(deps.memory.retainBatch).toHaveBeenCalledWith("user-1", [
      expect.objectContaining({ metadata: { source: "migration" } }),
    ]);
  });

  it("stamps source:skill and the skill's name in metadata for skill-staged rows", async () => {
    const rows = [pending({ id: "pm-1", source: "skill", skillName: "ci_watch" })];
    const deps = mockDeps(rows, [
      { network: "world", compartment: "technical", trust: "first-party" },
    ]);

    await drainPendingMemories(deps);

    expect(deps.memory.retainBatch).toHaveBeenCalledWith("user-1", [
      expect.objectContaining({ metadata: { source: "skill", skill: "ci_watch" } }),
    ]);
  });

  it("leaves rows in the store when retainBatch fails — no delete attempt", async () => {
    const rows = [pending({ id: "pm-1" })];
    const deps = mockDeps(rows, [
      { network: "world", compartment: "technical", trust: "first-party" },
    ]);
    (deps.memory.retainBatch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("Hindsight unreachable"),
    );

    await expect(drainPendingMemories(deps)).rejects.toThrow("Hindsight unreachable");
    expect(deps.store.deletePendingMemories).not.toHaveBeenCalled();
  });

  it("skips rows whose classification fails — keeps them in the table for retry", async () => {
    const rows = [
      pending({ id: "pm-good", content: "fact A" }),
      pending({ id: "pm-bad", content: "fact B" }),
    ];
    let call = 0;
    const provider = mockProvider({
      chat: vi.fn().mockImplementation(() => {
        const i = call++;
        if (i === 1) return Promise.reject(new Error("LLM down"));
        return Promise.resolve({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                network: "world",
                compartment: "technical",
                trust: "first-party",
              }),
            },
          ],
          stopReason: "end_turn",
          model: "mock",
          usage: { inputTokens: 10, outputTokens: 5 },
        });
      }),
    });
    const deps: DrainPendingDeps = {
      provider,
      model: "test-model",
      runInTx: fakeRunInTx,
      memory: { retainBatch: vi.fn().mockResolvedValue(undefined) },
      store: {
        getProfile: vi.fn().mockResolvedValue(undefined),
        listProfileClasses: vi.fn().mockResolvedValue([]),
        ...pendingStore(rows),
        deletePendingMemories: vi.fn().mockResolvedValue(undefined),
        getMemoryRules: vi.fn().mockResolvedValue([]),
      },
      fire: FIRE,
      customCompartments: [],
    };

    const result = await drainPendingMemories(deps);

    expect(result).toMatchObject({ drained: 1, unclassified: 1 });
    expect(deps.memory.retainBatch).toHaveBeenCalledWith("user-1", [
      expect.objectContaining({ content: "fact A" }),
    ]);
    expect(deps.store.deletePendingMemories).toHaveBeenCalledWith(expect.anything(), ["pm-good"]);
  });

  it("counts the rows and skips IO when every classification fails", async () => {
    const rows = [pending({ id: "pm-1" }), pending({ id: "pm-2" })];
    const deps: DrainPendingDeps = {
      provider: mockProvider({
        chat: vi.fn().mockRejectedValue(new Error("boom")),
      }),
      model: "test-model",
      runInTx: fakeRunInTx,
      memory: { retainBatch: vi.fn().mockResolvedValue(undefined) },
      store: {
        getProfile: vi.fn().mockResolvedValue(undefined),
        listProfileClasses: vi.fn().mockResolvedValue([]),
        ...pendingStore(rows),
        deletePendingMemories: vi.fn().mockResolvedValue(undefined),
        getMemoryRules: vi.fn().mockResolvedValue([]),
      },
      fire: FIRE,
      customCompartments: [],
    };

    const result = await drainPendingMemories(deps);

    expect(result).toEqual({
      drained: 0,
      byNetwork: {},
      withheld: 0,
      deferredToFirstParty: 0,
      unclassified: 2,
    });
    expect(deps.memory.retainBatch).not.toHaveBeenCalled();
    expect(deps.store.deletePendingMemories).not.toHaveBeenCalled();
  });

  it("recovers a trailing-comma classifier response via chatTyped repair (jsonrepair pre-pass)", async () => {
    // Regression: the classifier callsite passes `repair: {}` into chatTyped,
    // so jsonrepair runs unconditionally as a pre-pass. A trailing comma in
    // the structured-output response — a common provider sloppiness — must
    // not crash the drain, and must not consume a feedback retry budget.
    const rows = [pending({ id: "pm-1", content: "homelab IP is 10.0.10.10" })];
    const provider = mockProvider({
      chat: vi.fn().mockResolvedValue({
        content: [
          {
            type: "text",
            text: '{"network":"world","compartment":"technical","trust":"first-party",}',
          },
        ],
        stopReason: "end_turn",
        model: "mock",
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    });
    const deps: DrainPendingDeps = {
      provider,
      model: "test-model",
      runInTx: fakeRunInTx,
      memory: { retainBatch: vi.fn().mockResolvedValue(undefined) },
      store: {
        getProfile: vi.fn().mockResolvedValue(undefined),
        listProfileClasses: vi.fn().mockResolvedValue([]),
        ...pendingStore(rows),
        deletePendingMemories: vi.fn().mockResolvedValue(undefined),
        getMemoryRules: vi.fn().mockResolvedValue([]),
      },
      fire: FIRE,
      customCompartments: [],
    };

    const result = await drainPendingMemories(deps);

    expect(result.drained).toBe(1);
    expect(provider.chat).toHaveBeenCalledTimes(1);
  });
});

describe("drainPendingMemories — customCompartments threading", () => {
  it("templates customs into the classifier system prompt", async () => {
    const customs = [{ name: "dnd", description: "tabletop campaign notes" }];
    const rows = [pending({ id: "pm-1", content: "campaign uses SWN rules" })];
    const provider = mockProvider({
      chat: vi.fn().mockResolvedValue({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              network: "world",
              compartment: "dnd",
              trust: "first-party",
            }),
          },
        ],
        stopReason: "end_turn",
        model: "mock",
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    });
    const deps: DrainPendingDeps = {
      provider,
      model: "test-model",
      runInTx: fakeRunInTx,
      memory: { retainBatch: vi.fn().mockResolvedValue(undefined) },
      store: {
        getProfile: vi.fn().mockResolvedValue(undefined),
        listProfileClasses: vi.fn().mockResolvedValue([]),
        ...pendingStore(rows),
        deletePendingMemories: vi.fn().mockResolvedValue(undefined),
        getMemoryRules: vi.fn().mockResolvedValue([]),
      },
      fire: FIRE,
      customCompartments: customs,
    };

    await drainPendingMemories(deps);

    const call = vi.mocked(provider.chat).mock.calls[0]?.[0];
    const system = (call as { system?: string } | undefined)?.system ?? "";
    expect(system).toContain("**dnd**: tabletop campaign notes");
    expect(system).toContain("Custom compartments");
  });

  it("retains rows tagged with a custom compartment when the classifier emits it", async () => {
    const rows = [pending({ id: "pm-1", content: "campaign uses SWN rules" })];
    const deps: DrainPendingDeps = {
      provider: mockProvider({
        chat: vi.fn().mockResolvedValue({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                network: "world",
                compartment: "dnd",
                trust: "first-party",
              }),
            },
          ],
          stopReason: "end_turn",
          model: "mock",
          usage: { inputTokens: 10, outputTokens: 5 },
        }),
      }),
      model: "test-model",
      runInTx: fakeRunInTx,
      memory: { retainBatch: vi.fn().mockResolvedValue(undefined) },
      store: {
        getProfile: vi.fn().mockResolvedValue(undefined),
        listProfileClasses: vi.fn().mockResolvedValue([]),
        ...pendingStore(rows),
        deletePendingMemories: vi.fn().mockResolvedValue(undefined),
        getMemoryRules: vi.fn().mockResolvedValue([]),
      },
      fire: FIRE,
      customCompartments: [{ name: "dnd", description: "x" }],
    };

    const result = await drainPendingMemories(deps);

    expect(result.drained).toBe(1);
    expect(deps.memory.retainBatch).toHaveBeenCalledWith("user-1", [
      expect.objectContaining({
        tags: ["network:world", "compartment:dnd", "trust:first-party", "origin:unclassed"],
      }),
    ]);
  });

  it("treats a classifier emission outside core ∪ customs as a per-row failure (skip, not crash)", async () => {
    // When the structured-output parse fails on the strict compartment
    // enum, classifyOne logs and returns null — the row stays in
    // `pending_memories` for the next drain attempt. Other rows in the
    // same batch still drain. Without per-fire schema construction the
    // bad value would land in Hindsight unfilterable; this exercises
    // the safety net.
    const rows = [
      pending({ id: "pm-good", content: "valid" }),
      pending({ id: "pm-bad", content: "invalid" }),
    ];
    let call = 0;
    const provider = mockProvider({
      chat: vi.fn().mockImplementation(() => {
        const i = call++;
        const compartment = i === 0 ? "dnd" : "music";
        return Promise.resolve({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                network: "world",
                compartment,
                trust: "first-party",
              }),
            },
          ],
          stopReason: "end_turn",
          model: "mock",
          usage: { inputTokens: 10, outputTokens: 5 },
        });
      }),
    });
    const deps: DrainPendingDeps = {
      provider,
      model: "test-model",
      runInTx: fakeRunInTx,
      memory: { retainBatch: vi.fn().mockResolvedValue(undefined) },
      store: {
        getProfile: vi.fn().mockResolvedValue(undefined),
        listProfileClasses: vi.fn().mockResolvedValue([]),
        ...pendingStore(rows),
        deletePendingMemories: vi.fn().mockResolvedValue(undefined),
        getMemoryRules: vi.fn().mockResolvedValue([]),
      },
      fire: FIRE,
      customCompartments: [{ name: "dnd", description: "x" }],
    };

    const result = await drainPendingMemories(deps);

    expect(result.drained).toBe(1);
    // Only the good row's id is deleted — the bad row stays for retry.
    expect(deps.store.deletePendingMemories).toHaveBeenCalledWith(expect.anything(), ["pm-good"]);
  });
});

describe("classifyPendingIds", () => {
  it("reads the rows by id and returns ids and labels, no content", async () => {
    const deps = mockDeps(
      [pending({ id: "pm-1" }), pending({ id: "pm-2" }), pending({ id: "pm-3" })],
      [
        { network: "bank", compartment: "personal", trust: "first-party", withhold: false },
        { network: "bank", compartment: "health", trust: "first-party", withhold: true },
      ],
      [memoryRule(HEALTH_RULE)],
    );

    const result = await classifyPendingIds(
      { ...deps, customCompartments: [] },
      { ids: ["pm-1", "pm-3"] },
    );

    expect(deps.store.getPendingMemories).toHaveBeenCalledWith(expect.anything(), "user-1", [
      "pm-1",
      "pm-3",
    ]);
    expect(result).toEqual({
      classified: [
        {
          id: "pm-1",
          tags: {
            network: "bank",
            compartment: { kind: "core", value: "personal" },
            trust: "first-party",
          },
        },
      ],
      withheld: ["pm-3"],
      deferredToFirstParty: 0,
      unclassified: 0,
    });
  });

  it("returns a custom compartment as its row's id, never its name", async () => {
    const deps = mockDeps(
      [pending({ id: "pm-1" })],
      [{ network: "world", compartment: "dnd", trust: "first-party" }],
    );

    const result = await classifyPendingIds(
      { ...deps, customCompartments: [{ id: "cc-1", name: "dnd", description: "campaign" }] },
      { ids: ["pm-1"] },
    );

    expect(result.classified).toEqual([
      {
        id: "pm-1",
        tags: {
          network: "world",
          compartment: { kind: "custom", id: "cc-1" },
          trust: "first-party",
        },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("dnd");
  });

  it("classifies nothing for a row deleted since the batch was read", async () => {
    const deps = mockDeps([], []);

    const result = await classifyPendingIds(
      { ...deps, customCompartments: [] },
      { ids: ["pm-gone"] },
    );

    expect(result).toEqual({
      classified: [],
      withheld: [],
      deferredToFirstParty: 0,
      unclassified: 0,
    });
    expect(deps.provider.chat).not.toHaveBeenCalled();
  });
});

describe("retainClassifiedPending", () => {
  const TAGS = {
    network: "bank",
    compartment: { kind: "core", value: "personal" },
    trust: "first-party",
  } as const;

  function retainDeps(rows: PendingMemory[], customs: ReadonlyArray<CustomCompartment> = []) {
    const deps = mockDeps(rows, []);
    return {
      ...deps,
      store: { ...deps.store, listCustomCompartments: vi.fn().mockResolvedValue(customs) },
    };
  }

  it("retains each row read by id under its labels and its id as the document id", async () => {
    const deps = retainDeps([
      pending({ id: "pm-1", content: "prefers tea", origin: { kind: "class", name: "intimate" } }),
    ]);

    const retained = await retainClassifiedPending(deps, {
      userId: "user-1",
      rows: [{ id: "pm-1", tags: TAGS }],
    });

    expect(retained).toEqual(["pm-1"]);
    expect(deps.memory.retainBatch).toHaveBeenCalledWith("user-1", [
      expect.objectContaining({
        content: "prefers tea",
        documentId: "pm-1",
        tags: [
          "network:bank",
          "compartment:personal",
          "trust:first-party",
          "profile_class:intimate",
        ],
      }),
    ]);
  });

  it("retains nothing, and returns no id, for a row another drain deleted since", async () => {
    const deps = retainDeps([]);

    const retained = await retainClassifiedPending(deps, {
      userId: "user-1",
      rows: [{ id: "pm-1", tags: TAGS }],
    });

    expect(retained).toEqual([]);
    expect(deps.memory.retainBatch).not.toHaveBeenCalled();
  });

  it("names a custom compartment from its row, and leaves a row pending once that is gone", async () => {
    const custom: CustomCompartment = {
      id: "cc-1",
      userId: "user-1",
      name: "dnd",
      description: "campaign",
      createdAt: new Date(0),
    };
    const deps = retainDeps([pending({ id: "pm-1" }), pending({ id: "pm-2" })], [custom]);

    const retained = await retainClassifiedPending(deps, {
      userId: "user-1",
      rows: [
        { id: "pm-1", tags: { ...TAGS, compartment: { kind: "custom", id: "cc-1" } } },
        { id: "pm-2", tags: { ...TAGS, compartment: { kind: "custom", id: "cc-deleted" } } },
      ],
    });

    expect(retained).toEqual(["pm-1"]);
    expect(deps.memory.retainBatch).toHaveBeenCalledExactlyOnceWith("user-1", [
      expect.objectContaining({
        documentId: "pm-1",
        tags: ["network:bank", "compartment:dnd", "trust:first-party", "origin:unclassed"],
      }),
    ]);
  });
});

describe("buildRetainItems", () => {
  function classified(overrides: Partial<ClassifiedRow> = {}): ClassifiedRow {
    return {
      id: "pm-1",
      content: "user prefers tea",
      context: null,
      source: "live_retain",
      origin: { kind: "unclassed" },
      skillName: null,
      tags: { network: "bank", compartment: "personal", trust: "first-party" },
      ...overrides,
    };
  }

  it("stamps the class of a row that has one", () => {
    const items = buildRetainItems([classified({ origin: { kind: "class", name: "intimate" } })]);
    expect(items[0]?.tags).toEqual([
      "network:bank",
      "compartment:personal",
      "trust:first-party",
      "profile_class:intimate",
    ]);
  });

  it("stamps an unclassed row as unclassed", () => {
    const items = buildRetainItems([classified()]);
    expect(items[0]?.tags).toEqual([
      "network:bank",
      "compartment:personal",
      "trust:first-party",
      "origin:unclassed",
    ]);
  });

  it("stamps no origin on a row of unknown origin", () => {
    const items = buildRetainItems([classified({ origin: { kind: "unknown" } })]);
    expect(items[0]?.tags).toEqual(["network:bank", "compartment:personal", "trust:first-party"]);
  });

  it("keys each item on its pending row id, so a repeat drain of a row replaces its document", () => {
    const items = buildRetainItems([classified({ id: "pm-a" }), classified({ id: "pm-b" })]);
    expect(items.map((i) => i.documentId)).toEqual(["pm-a", "pm-b"]);
  });

  it("stamps each row with its OWN class — speaker isolation under mixed batches", () => {
    // Regression for the bug where a single drain batch containing rows
    // staged by different profiles got tagged with the firing
    // conversation's class, leaking across the speaker-isolation
    // boundary. Each row carries its own origin.
    const items = buildRetainItems([
      classified({ id: "pm-intimate", origin: { kind: "class", name: "intimate" } }),
      classified({ id: "pm-general", origin: { kind: "class", name: "general" } }),
      classified({ id: "pm-untagged", origin: { kind: "unclassed" } }),
    ]);
    expect(items[0]?.tags).toContain("profile_class:intimate");
    expect(items[0]?.tags).not.toContain("profile_class:general");
    expect(items[1]?.tags).toContain("profile_class:general");
    expect(items[1]?.tags).not.toContain("profile_class:intimate");
    expect(items[2]?.tags).not.toContainEqual(expect.stringMatching(/^profile_class:/));
  });
});
