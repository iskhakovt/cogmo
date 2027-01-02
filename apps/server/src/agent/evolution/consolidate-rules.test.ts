import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import { mockProvider } from "../../test/factories.js";
import type { ExtractionRule } from "../store/index.js";
import { type ConsolidationDeps, consolidateRules } from "./consolidate-rules.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const FIRE = { profileId: "profile-1", userId: "user-1" };

/** Three global rules whose ids look nothing like the labels the prompt gives them. */
const LABELLED_RULES: ExtractionRule[] = [
  {
    id: "rule-a",
    rule: "Be concise",
    category: "style",
    status: "live",
    observationCount: 3,
    priority: 100,
    channelType: null,
    userId: "user-1",
    origin: "origin:unclassed",
  },
  {
    id: "rule-b",
    rule: "Use tables for data",
    category: "domain",
    status: "live",
    observationCount: 4,
    priority: 100,
    channelType: null,
    userId: "user-1",
    origin: "origin:unclassed",
  },
  {
    id: "rule-c",
    rule: "Keep replies short",
    category: "style",
    status: "live",
    observationCount: 2,
    priority: 100,
    channelType: null,
    userId: "user-1",
    origin: "origin:unclassed",
  },
];

/**
 * Build deps where each LLM call returns a fixed response. The provider
 * is called once per channel-scoped group (>=2 rules), so a test with
 * mixed scopes passes one entry per scope in `chatTypedResponses` —
 * iteration order matches `Object.entries` of the grouped record.
 */
function mockConsolidationDeps(
  chatTypedResponses: Array<{ groups: Array<Record<string, unknown>> }>,
  storeOverrides?: Partial<ConsolidationDeps["store"]>,
): ConsolidationDeps {
  const chatMock = vi.fn();
  for (const response of chatTypedResponses) {
    chatMock.mockResolvedValueOnce({
      content: [{ type: "text", text: JSON.stringify(response) }],
      stopReason: "end_turn",
      model: "mock",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  }

  const provider = mockProvider({ chat: chatMock });

  const defaultRules: ExtractionRule[] = [
    {
      id: "r1",
      rule: "Be concise",
      category: "style",
      status: "live",
      observationCount: 3,
      priority: 100,
      channelType: null,
      userId: "user-1",
      origin: "origin:unclassed",
    },
    {
      id: "r2",
      rule: "Keep it short",
      category: "style",
      status: "live",
      observationCount: 2,
      priority: 100,
      channelType: null,
      userId: "user-1",
      origin: "origin:unclassed",
    },
    {
      id: "r3",
      rule: "Use tables for data",
      category: "domain",
      status: "live",
      observationCount: 4,
      priority: 100,
      channelType: null,
      userId: "user-1",
      origin: "origin:unclassed",
    },
  ];

  return {
    provider,
    model: "test-model",
    runInTx: fakeRunInTx,
    store: {
      getProfile: vi.fn().mockResolvedValue(undefined),
      listProfileClasses: vi.fn().mockResolvedValue([]),
      getCorrections: vi.fn().mockResolvedValue(defaultRules),
      replaceRules: vi.fn().mockResolvedValue(ok({ id: "new-rule-1" })),
      ...storeOverrides,
    },
  };
}

describe("consolidateRules", () => {
  it("merges similar rules and calls replaceRules", async () => {
    const deps = mockConsolidationDeps([
      {
        groups: [
          {
            originalIds: ["R1", "R2"],
            mergedRule: "Be concise and brief in responses",
            category: "style",
          },
        ],
      },
    ]);

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(1);
    expect(result.rulesRemoved).toBe(1); // 2 rules → 1 = 1 removed
    expect(deps.store.replaceRules).toHaveBeenCalledWith(expect.anything(), {
      oldIds: ["r1", "r2"],
      newRule: {
        rule: "Be concise and brief in responses",
        category: "style",
        profileId: null,
        userId: "user-1",
        origin: "origin:unclassed",
        channelType: null,
        priority: 100,
        observationCount: 5, // 3 + 2
      },
    });
  });

  describe("a group a retirement changed", () => {
    /** Two style rules and two domain rules, labelled R1–R4 in that order. */
    const PAIRS: ExtractionRule[] = [
      { ...expectDefined(LABELLED_RULES[0], "a"), id: "s1", rule: "A style" },
      { ...expectDefined(LABELLED_RULES[0], "a"), id: "s2", rule: "B style" },
      { ...expectDefined(LABELLED_RULES[1], "b"), id: "d1", rule: "C domain" },
      { ...expectDefined(LABELLED_RULES[1], "b"), id: "d2", rule: "D domain" },
    ];
    const GROUPS = {
      groups: [
        { originalIds: ["R1", "R2"], mergedRule: "Style", category: "style" },
        { originalIds: ["R3", "R4"], mergedRule: "Domain", category: "domain" },
      ],
    };

    it("is skipped, and the next group merges", async () => {
      const replaceRules = vi
        .fn()
        .mockResolvedValueOnce(err({ kind: "rule_group_changed", deleted: 1 }))
        .mockResolvedValueOnce(ok({ id: "merged" }));
      const deps = mockConsolidationDeps([GROUPS], {
        getCorrections: vi.fn().mockResolvedValue(PAIRS),
        replaceRules,
      });
      const warn = vi.spyOn(logger, "warn");

      const result = await consolidateRules(FIRE, deps);

      expect(result).toEqual({ mergedGroups: 1, rulesRemoved: 1 });
      expect(replaceRules.mock.calls.map(([, params]) => params.oldIds)).toEqual([
        ["s1", "s2"],
        ["d1", "d2"],
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ oldIds: ["s1", "s2"] }),
        expect.stringContaining("retired or merged"),
      );
      warn.mockRestore();
    });

    it("propagates any other failure", async () => {
      const deps = mockConsolidationDeps([GROUPS], {
        getCorrections: vi.fn().mockResolvedValue(PAIRS),
        replaceRules: vi.fn().mockRejectedValue(new Error("connection reset")),
      });

      await expect(consolidateRules(FIRE, deps)).rejects.toThrow("connection reset");
    });
  });

  it("returns zeros when no merges needed", async () => {
    const deps = mockConsolidationDeps([{ groups: [] }]);

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(0);
    expect(result.rulesRemoved).toBe(0);
    expect(deps.store.replaceRules).not.toHaveBeenCalled();
  });

  it("skips consolidation when fewer than 2 rules exist", async () => {
    const deps = mockConsolidationDeps([{ groups: [] }], {
      getCorrections: vi.fn().mockResolvedValue([
        {
          id: "r1",
          rule: "Only one",
          category: "style",
          status: "live",
          observationCount: 1,
          priority: 100,
          channelType: null,
          userId: "user-1",
          origin: "origin:unclassed",
        },
      ] satisfies ExtractionRule[]),
    });

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(0);
    // chatTyped should not have been called
    expect(deps.provider.chat).not.toHaveBeenCalled();
  });

  it("replaces the rules a group's labels name", async () => {
    const deps = mockConsolidationDeps([
      {
        groups: [
          { originalIds: ["R1", "R2"], mergedRule: "Be brief and concise", category: "style" },
        ],
      },
    ]);
    vi.mocked(deps.store.getCorrections).mockResolvedValue(LABELLED_RULES);

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(1);
    expect(deps.store.replaceRules).toHaveBeenCalledWith(expect.anything(), {
      oldIds: ["rule-a", "rule-c"],
      newRule: {
        rule: "Be brief and concise",
        category: "style",
        profileId: null,
        userId: "user-1",
        origin: "origin:unclassed",
        channelType: null,
        priority: 100,
        observationCount: 5, // 3 + 2
      },
    });
  });

  it("labels rules by priority, then text, whatever order their ids sort in", async () => {
    // Ids and creation order differ between runs; labels must not.
    const rules: ExtractionRule[] = [
      { ...expectDefined(LABELLED_RULES[0], "rule-a"), rule: "Zebra rule" },
      { ...expectDefined(LABELLED_RULES[2], "rule-c"), rule: "Alpha rule" },
      { ...expectDefined(LABELLED_RULES[1], "rule-b"), priority: 50 },
    ];
    const deps = mockConsolidationDeps([
      {
        groups: [{ originalIds: ["R2", "R3"], mergedRule: "Merged", category: "style" }],
      },
    ]);
    vi.mocked(deps.store.getCorrections).mockResolvedValue(rules);

    await consolidateRules(FIRE, deps);

    const system = expectDefined(vi.mocked(deps.provider.chat).mock.calls[0], "chat call")[0]
      .system;
    expect(system).toContain("[R1] (domain, seen 4x) Use tables for data");
    expect(system).toContain("[R2] (style, seen 2x) Alpha rule");
    expect(system).toContain("[R3] (style, seen 3x) Zebra rule");
    expect(deps.store.replaceRules).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ oldIds: ["rule-c", "rule-a"] }),
    );
  });

  it("skips a group that names a label outside the list", async () => {
    const deps = mockConsolidationDeps([
      {
        groups: [{ originalIds: ["R1", "R4"], mergedRule: "Off by one", category: "style" }],
      },
    ]);
    vi.mocked(deps.store.getCorrections).mockResolvedValue(LABELLED_RULES);
    const warn = vi.spyOn(logger, "warn");

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(0);
    expect(deps.store.replaceRules).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ unknownLabels: ["R4"] }),
      expect.stringContaining("merge group"),
    );
    warn.mockRestore();
  });

  it("shows the model a label for each rule, never its id", async () => {
    const deps = mockConsolidationDeps([{ groups: [] }]);
    vi.mocked(deps.store.getCorrections).mockResolvedValue(LABELLED_RULES);

    await consolidateRules(FIRE, deps);

    const system = expectDefined(vi.mocked(deps.provider.chat).mock.calls[0], "chat call")[0]
      .system;
    expect(system).toContain("[R1] (style, seen 3x) Be concise");
    expect(system).toContain("[R2] (style, seen 2x) Keep replies short");
    expect(system).not.toContain("rule-a");
  });

  it("skips a merge group that spans categories", async () => {
    const deps = mockConsolidationDeps([
      {
        groups: [
          {
            originalIds: ["R1", "R3"],
            mergedRule: "Bad merge",
            category: "style",
          },
        ],
      },
    ]);

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(0);
    expect(result.rulesRemoved).toBe(0);
    expect(deps.store.replaceRules).not.toHaveBeenCalled();
  });

  it("skips only inactive rules before consolidating", async () => {
    const deps = mockConsolidationDeps([{ groups: [] }], {
      getCorrections: vi.fn().mockResolvedValue([
        {
          id: "r1",
          rule: "Active",
          category: "style",
          status: "live",
          observationCount: 2,
          priority: 100,
          channelType: null,
          userId: "user-1",
          origin: "origin:unclassed",
        },
        {
          id: "r2",
          rule: "Learning",
          category: "style",
          status: "learning",
          observationCount: 1,
          priority: 100,
          channelType: null,
          userId: "user-1",
          origin: "origin:unclassed",
        },
      ] satisfies ExtractionRule[]),
    });

    const result = await consolidateRules(FIRE, deps);

    // Only 1 active rule — below threshold of 2, skips LLM call
    expect(result.mergedGroups).toBe(0);
    expect(deps.provider.chat).not.toHaveBeenCalled();
  });

  it("merges same-channel rules within a group", async () => {
    const deps = mockConsolidationDeps(
      [
        {
          groups: [
            {
              originalIds: ["R1", "R2"],
              mergedRule: "Avoid markdown headings in Telegram replies",
              category: "style",
            },
          ],
        },
      ],
      {
        getCorrections: vi.fn().mockResolvedValue([
          {
            id: "r1",
            rule: "Don't use markdown headings on Telegram",
            category: "style",
            status: "live",
            observationCount: 3,
            priority: 100,
            channelType: "telegram",
            userId: "user-1",
            origin: "origin:unclassed",
          },
          {
            id: "r2",
            rule: "Skip section headings in Telegram messages",
            category: "style",
            status: "live",
            observationCount: 2,
            priority: 100,
            channelType: "telegram",
            userId: "user-1",
            origin: "origin:unclassed",
          },
        ] satisfies ExtractionRule[]),
      },
    );

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(1);
    expect(result.rulesRemoved).toBe(1);
    expect(deps.store.replaceRules).toHaveBeenCalledTimes(1);
    expect(deps.store.replaceRules).toHaveBeenCalledWith(expect.anything(), {
      oldIds: ["r1", "r2"],
      newRule: {
        rule: "Avoid markdown headings in Telegram replies",
        category: "style",
        profileId: null,
        userId: "user-1",
        origin: "origin:unclassed",
        channelType: "telegram",
        priority: 100,
        observationCount: 5,
      },
    });
  });

  it("consolidates global and channel-scoped rules independently in one fire", async () => {
    // The two scopes are consolidated as independent LLM calls, each
    // emitting a `replaceRules` write that preserves its scope's
    // `channelType`. Order between scopes is not part of the contract;
    // the chat mock dispatches by which rules appear in the prompt, and
    // each scope labels its own rules from R1.
    const globalResponse = {
      groups: [
        {
          originalIds: ["R1", "R2"],
          mergedRule: "Be concise globally",
          category: "style",
        },
      ],
    };
    const telegramResponse = {
      groups: [
        {
          originalIds: ["R1", "R2"],
          mergedRule: "Avoid markdown headings on Telegram",
          category: "style",
        },
      ],
    };
    const chatMock = vi.fn(async ({ system }: { system: string }) => {
      const response = system.includes("Be concise") ? globalResponse : telegramResponse;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(response) }],
        stopReason: "end_turn" as const,
        model: "mock",
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    });
    const provider = mockProvider({ chat: chatMock });
    const deps: ConsolidationDeps = {
      provider,
      model: "test-model",
      runInTx: fakeRunInTx,
      store: {
        getProfile: vi.fn().mockResolvedValue(undefined),
        listProfileClasses: vi.fn().mockResolvedValue([]),
        getCorrections: vi.fn().mockResolvedValue([
          {
            id: "g1",
            rule: "Be concise",
            category: "style",
            status: "live",
            observationCount: 3,
            priority: 100,
            channelType: null,
            userId: "user-1",
            origin: "origin:unclassed",
          },
          {
            id: "g2",
            rule: "Keep it short",
            category: "style",
            status: "live",
            observationCount: 2,
            priority: 100,
            channelType: null,
            userId: "user-1",
            origin: "origin:unclassed",
          },
          {
            id: "t1",
            rule: "Don't use markdown headings on Telegram",
            category: "style",
            status: "live",
            observationCount: 4,
            priority: 100,
            channelType: "telegram",
            userId: "user-1",
            origin: "origin:unclassed",
          },
          {
            id: "t2",
            rule: "Skip section headings in Telegram messages",
            category: "style",
            status: "live",
            observationCount: 1,
            priority: 100,
            channelType: "telegram",
            userId: "user-1",
            origin: "origin:unclassed",
          },
        ] satisfies ExtractionRule[]),
        replaceRules: vi.fn().mockResolvedValue(ok({ id: "new-rule-1" })),
      },
    };

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(2);
    expect(result.rulesRemoved).toBe(2);
    expect(deps.provider.chat).toHaveBeenCalledTimes(2);
    expect(deps.store.replaceRules).toHaveBeenCalledTimes(2);

    const replaceCalls = vi.mocked(deps.store.replaceRules).mock.calls;
    expect(replaceCalls).toEqual(
      expect.arrayContaining([
        [
          expect.anything(),
          {
            oldIds: ["g1", "g2"],
            newRule: {
              rule: "Be concise globally",
              category: "style",
              profileId: null,
              userId: "user-1",
              origin: "origin:unclassed",
              channelType: null,
              priority: 100,
              observationCount: 5,
            },
          },
        ],
        [
          expect.anything(),
          {
            oldIds: ["t1", "t2"],
            newRule: {
              rule: "Avoid markdown headings on Telegram",
              category: "style",
              profileId: null,
              userId: "user-1",
              origin: "origin:unclassed",
              channelType: "telegram",
              priority: 100,
              observationCount: 5,
            },
          },
        ],
      ]),
    );
  });

  it("does not call LLM for a single-rule channel group", async () => {
    // Telegram group has 1 rule (below threshold), global group has 2.
    // Only the global group should trigger an LLM call.
    const deps = mockConsolidationDeps(
      [
        {
          groups: [
            {
              originalIds: ["R1", "R2"],
              mergedRule: "Be concise globally",
              category: "style",
            },
          ],
        },
      ],
      {
        getCorrections: vi.fn().mockResolvedValue([
          {
            id: "g1",
            rule: "Be concise",
            category: "style",
            status: "live",
            observationCount: 3,
            priority: 100,
            channelType: null,
            userId: "user-1",
            origin: "origin:unclassed",
          },
          {
            id: "g2",
            rule: "Keep it short",
            category: "style",
            status: "live",
            observationCount: 2,
            priority: 100,
            channelType: null,
            userId: "user-1",
            origin: "origin:unclassed",
          },
          {
            id: "t1",
            rule: "Don't use markdown headings on Telegram",
            category: "style",
            status: "live",
            observationCount: 4,
            priority: 100,
            channelType: "telegram",
            userId: "user-1",
            origin: "origin:unclassed",
          },
        ] satisfies ExtractionRule[]),
      },
    );

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(1);
    expect(result.rulesRemoved).toBe(1);
    expect(deps.provider.chat).toHaveBeenCalledTimes(1);
    expect(deps.store.replaceRules).toHaveBeenCalledTimes(1);
  });

  it("recovers a trailing-comma consolidation response via chatTyped repair", async () => {
    // Regression: consolidate-rules passes `repair: {}` into chatTyped, so a
    // trailing comma in the structured-output response is fixed by the
    // jsonrepair pre-pass instead of crashing the consolidation run.
    const chatMock = vi.fn().mockResolvedValue({
      content: [
        {
          type: "text",
          text: '{"groups":[{"originalIds":["R1","R2"],"mergedRule":"Be concise and brief","category":"style",},],}',
        },
      ],
      stopReason: "end_turn",
      model: "mock",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const deps: ConsolidationDeps = {
      provider: mockProvider({ chat: chatMock }),
      model: "test-model",
      runInTx: fakeRunInTx,
      store: {
        getProfile: vi.fn().mockResolvedValue(undefined),
        listProfileClasses: vi.fn().mockResolvedValue([]),
        getCorrections: vi.fn().mockResolvedValue([
          {
            id: "r1",
            rule: "Be concise",
            category: "style",
            status: "live",
            observationCount: 3,
            priority: 100,
            channelType: null,
            userId: "user-1",
            origin: "origin:unclassed",
          },
          {
            id: "r2",
            rule: "Keep it short",
            category: "style",
            status: "live",
            observationCount: 2,
            priority: 100,
            channelType: null,
            userId: "user-1",
            origin: "origin:unclassed",
          },
        ] satisfies ExtractionRule[]),
        replaceRules: vi.fn().mockResolvedValue(ok({ id: "new-rule-1" })),
      },
    };

    const result = await consolidateRules(FIRE, deps);

    expect(result.mergedGroups).toBe(1);
    expect(chatMock).toHaveBeenCalledTimes(1);
  });
});
