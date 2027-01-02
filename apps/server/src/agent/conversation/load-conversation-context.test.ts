import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { mockAgentStore } from "../../test/factories.js";
import { createTestDatabase } from "../../test/pglite.js";
import type { CoreMemoryScope } from "../core-memory/scope.js";
import { DrizzleAgentStore, type Profile } from "../store/index.js";
import { loadConversationContext } from "./load-conversation-context.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);
const UNCLASSED: CoreMemoryScope = { kind: "unclassed" };

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: "p1",
    userId: null,
    name: "default",
    basePrompt: "be helpful",
    model: "m",
    summarizationModel: null,
    extractionModel: null,
    autoRecall: "heuristic",
    voiceMode: "auto",
    toolSet: [],
    memoryScope: null,
    profileClass: null,
    streamChunkChars: 4000,
    streamEdits: true,
    codingAutoapproveMode: "off",
    private: false,
    ...overrides,
  };
}

describe("loadConversationContext", () => {
  it("loads the rules and core memory its turn may be shown", async () => {
    const agentStore = mockAgentStore({
      getActiveRules: vi
        .fn()
        .mockResolvedValue([{ rule: "Be concise", section: "learned", channelType: "telegram" }]),
      getCoreMemoryBlocks: vi
        .fn()
        .mockResolvedValue([{ profileClass: null, key: "user_profile", content: "Sam" }]),
    });

    const result = await loadConversationContext(
      { runInTx: fakeRunInTx, agentStore },
      { userId: "u1", coreMemoryScope: UNCLASSED, profile: profile() },
    );

    expect(result).toEqual({
      rules: [{ rule: "Be concise", section: "learned", channelType: "telegram" }],
      coreMemory: {
        scope: UNCLASSED,
        blocks: [{ profileClass: null, key: "user_profile", content: "Sam" }],
      },
    });

    expect(agentStore.getActiveRules).toHaveBeenCalledWith(FAKE_TX, {
      profileId: "p1",
      userId: "u1",
      seesUserRules: true,
      mayBeShown: expect.any(Function),
    });
    expect(agentStore.getCoreMemoryBlocks).toHaveBeenCalledWith(FAKE_TX, "u1", null);
  });

  it("skips the rules lookup when profile is undefined", async () => {
    const agentStore = mockAgentStore({
      getActiveRules: vi.fn().mockResolvedValue([]),
    });
    const result = await loadConversationContext(
      { runInTx: fakeRunInTx, agentStore },
      { userId: "u1", coreMemoryScope: UNCLASSED, profile: undefined },
    );

    expect(result.rules).toEqual([]);
    expect(agentStore.getActiveRules).not.toHaveBeenCalled();
  });
});

describe("loadConversationContext core memory scope", () => {
  it("reads the frozen class's view", async () => {
    const agentStore = mockAgentStore();

    await loadConversationContext(
      { runInTx: fakeRunInTx, agentStore },
      {
        userId: "u1",
        coreMemoryScope: { kind: "classed", profileClass: "coder", restricted: false },
        profile: profile(),
      },
    );

    expect(agentStore.getCoreMemoryBlocks).toHaveBeenCalledWith(FAKE_TX, "u1", "coder");
  });

  it("renders the user's instruction rules in a classed scope", async () => {
    const agentStore = mockAgentStore();

    await loadConversationContext(
      { runInTx: fakeRunInTx, agentStore },
      {
        userId: "u1",
        coreMemoryScope: { kind: "classed", profileClass: "coder", restricted: true },
        profile: profile(),
      },
    );

    expect(agentStore.getActiveRules).toHaveBeenCalledWith(FAKE_TX, {
      profileId: "p1",
      userId: "u1",
      seesUserRules: true,
      mayBeShown: expect.any(Function),
    });
  });

  it("withholds the user's instruction rules from a turn without core memory", async () => {
    const agentStore = mockAgentStore();

    await loadConversationContext(
      { runInTx: fakeRunInTx, agentStore },
      { userId: "u1", coreMemoryScope: { kind: "none" }, profile: profile() },
    );

    expect(agentStore.getActiveRules).toHaveBeenCalledWith(FAKE_TX, {
      profileId: "p1",
      userId: "u1",
      seesUserRules: false,
      mayBeShown: expect.any(Function),
    });
  });

  it("reads no core memory for a turn without it", async () => {
    const agentStore = mockAgentStore();

    const result = await loadConversationContext(
      { runInTx: fakeRunInTx, agentStore },
      { userId: "u1", coreMemoryScope: { kind: "none" }, profile: profile() },
    );

    expect(result.coreMemory).toEqual({ scope: { kind: "none" }, blocks: [] });
    expect(agentStore.getCoreMemoryBlocks).not.toHaveBeenCalled();
  });
});

describe("loadConversationContext core memory (PGlite)", () => {
  let runInTx: Transactor;
  let close: () => Promise<void>;
  const agentStore = new DrizzleAgentStore();

  beforeAll(async () => {
    ({ tx: runInTx, close } = await createTestDatabase());
  });

  afterAll(async () => {
    await close();
  });

  it("loads the core memory of the user it is given, not another user's", async () => {
    // The first user created is the one bootstrap resolves as the install's
    // user; the conversation belongs to the second.
    const first = await runInTx((tx) => agentStore.createUser(tx));
    const second = await runInTx((tx) => agentStore.createUser(tx));
    await runInTx(async (tx) => {
      await agentStore.upsertCoreMemoryBlock(tx, {
        userId: first.id,
        profileClass: null,
        key: "user_profile",
        content: "Name: Ana",
      });
      await agentStore.upsertCoreMemoryBlock(tx, {
        userId: second.id,
        profileClass: null,
        key: "user_profile",
        content: "Name: Ben",
      });
      await agentStore.upsertCoreMemoryBlock(tx, {
        userId: second.id,
        profileClass: null,
        key: "preferences",
        content: "Metric units",
      });
    });

    const context = await loadConversationContext(
      { runInTx, agentStore },
      {
        userId: second.id,
        coreMemoryScope: UNCLASSED,
        profile: undefined,
      },
    );

    expect(context.coreMemory.blocks).toEqual([
      { profileClass: null, key: "preferences", content: "Metric units" },
      { profileClass: null, key: "user_profile", content: "Name: Ben" },
    ]);
  });
});
