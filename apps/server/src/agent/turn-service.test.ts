import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { expectDefined } from "../test/assertions.js";
import {
  FAKE_TX,
  fakeRunInTx,
  mockAgentStore,
  mockFilesService,
  mockMemoryProvider,
} from "../test/factories.js";
import type { PipelinesService } from "./pipeline/pipelines-service.js";
import type { SchedulingService } from "./scheduling/scheduling-service.js";
import { buildTurnService, type TurnServiceArgs } from "./turn-service.js";

async function harness() {
  const agentStore = mockAgentStore({
    listProfileClasses: vi.fn().mockResolvedValue([
      { name: "intimate", restricted: true },
      { name: "general", restricted: false },
    ]),
  });
  const profile = expectDefined(await agentStore.getProfile(FAKE_TX, "profile-1"), "profile");
  const memory = mockMemoryProvider();
  const fileWorkspace = {
    forConversation: vi.fn(() => conversationFiles),
    forRun: vi.fn(() => mockFilesService()),
  };
  const deps = { runInTx: fakeRunInTx, agentStore, memory, fileWorkspace };
  return { deps, agentStore, memory, profile, fileWorkspace };
}

const conversationFiles = mockFilesService();

const noNamespaces: Omit<TurnServiceArgs, "userId" | "profile"> = {
  conversationId: "conv-1",
  coreMemoryScope: { kind: "unclassed" },
  coding: undefined,
  skills: undefined,
  scheduling: undefined,
  pipelines: undefined,
  retainWriter: fakeRunInTx,
};

describe("buildTurnService", () => {
  it("reads the conversation user's bank under that user's class registry", async () => {
    const { deps, agentStore, memory, profile } = await harness();

    const service = await buildTurnService(deps, { userId: "user-7", profile, ...noNamespaces });
    await service.memory.recall("query");

    expect(agentStore.listProfileClasses).toHaveBeenCalledWith(expect.anything(), "user-7");
    expect(memory.recall).toHaveBeenCalledWith("user-7", "query", {
      tagGroups: [
        {
          and: [
            { tags: ["origin:unclassed", "profile_class:general"], match: "any_strict" },
            { not: { tags: ["profile_class:intimate"], match: "any" } },
          ],
        },
      ],
    });
  });

  it("reads the profile's grants with the registry, not from the caller's older row", async () => {
    const { deps, agentStore, memory, profile } = await harness();
    vi.mocked(agentStore.getProfile).mockResolvedValue({ ...profile, memoryScope: null });

    // Since the caller's read, the scope lost its grant and the class was made again.
    const service = await buildTurnService(deps, {
      userId: "user-7",
      profile: {
        ...profile,
        profileClass: "intimate",
        memoryScope: {
          compartments: ["personal"],
          trust: ["first-party"],
          profileClasses: ["intimate"],
        },
      },
      ...noNamespaces,
    });
    await service.memory.recall("query");

    expect(memory.recall).toHaveBeenCalledWith("user-7", "query", {
      tagGroups: [
        {
          and: [
            { tags: ["origin:unclassed", "profile_class:general"], match: "any_strict" },
            { not: { tags: ["profile_class:intimate"], match: "any" } },
          ],
        },
      ],
    });
  });

  it("gives a conversation's turn that conversation's files, and a run outside one its own", async () => {
    const { deps, profile, fileWorkspace } = await harness();

    const turn = await buildTurnService(deps, { userId: "user-7", profile, ...noNamespaces });
    const run = await buildTurnService(deps, {
      userId: "user-7",
      profile,
      ...noNamespaces,
      conversationId: null,
    });

    expect(turn.files).toBe(conversationFiles);
    expect(fileWorkspace.forConversation).toHaveBeenCalledExactlyOnceWith("conv-1");
    expect(run.files).not.toBe(conversationFiles);
    expect(fileWorkspace.forRun).toHaveBeenCalledOnce();
  });

  it("routes core memory reads and writes to the user's unclassed scope", async () => {
    const { deps, agentStore, profile } = await harness();

    const service = await buildTurnService(deps, { userId: "user-7", profile, ...noNamespaces });
    await service.coreMemory.get();
    await service.coreMemory.update("persona", "terse");

    expect(agentStore.getCoreMemoryBlocks).toHaveBeenCalledWith(expect.anything(), "user-7", null);
    expect(agentStore.upsertCoreMemoryBlock).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-7",
      profileClass: null,
      key: "persona",
      content: "terse",
    });
  });

  it("confines core memory to the frozen class, not the profile row's", async () => {
    const { deps, agentStore, profile } = await harness();

    const service = await buildTurnService(deps, {
      userId: "user-7",
      profile: { ...profile, profileClass: null },
      ...noNamespaces,
      coreMemoryScope: { kind: "classed", profileClass: "intimate", restricted: true },
    });
    await service.coreMemory.get();
    const written = await service.coreMemory.update("identity", "Name: Thorin");

    expect(agentStore.getCoreMemoryBlocks).toHaveBeenCalledWith(
      expect.anything(),
      "user-7",
      "intimate",
    );
    expect(written._unsafeUnwrap()).toEqual({
      kind: "override",
      profileClass: "intimate",
      leftOut: [],
    });
    expect(agentStore.upsertCoreMemoryBlock).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-7",
      profileClass: "intimate",
      key: "identity",
      content: "Name: Thorin",
    });
  });

  it("gives a turn without core memory no blocks and refuses its writes", async () => {
    const { deps, agentStore, profile } = await harness();

    const service = await buildTurnService(deps, {
      userId: "user-7",
      profile,
      ...noNamespaces,
      coreMemoryScope: { kind: "none" },
    });

    expect(await service.coreMemory.get()).toEqual({ scope: { kind: "none" }, blocks: [] });
    expect((await service.coreMemory.update("identity", "x"))._unsafeUnwrapErr()).toEqual({
      code: "core_memory_unavailable",
    });
    expect(agentStore.getCoreMemoryBlocks).not.toHaveBeenCalled();
    expect(agentStore.upsertCoreMemoryBlock).not.toHaveBeenCalled();
  });

  it("stages live retains with the speaking profile's id snapshotted", async () => {
    const { deps, agentStore, profile } = await harness();

    const service = await buildTurnService(deps, { userId: "user-7", profile, ...noNamespaces });
    await service.memory.stageRetain("likes tea", { context: "chat" });

    expect(agentStore.stagePendingMemory).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-7",
      profileId: "profile-1",
      content: "likes tea",
      context: "chat",
      source: "live_retain",
    });
  });

  it("stages a skill's retain as source skill, naming the skill", async () => {
    const { deps, agentStore, profile } = await harness();

    const service = await buildTurnService(deps, { userId: "user-7", profile, ...noNamespaces });
    await service.memory.stageRetain("the build is green", {
      context: "from skill 'ci_watch'",
      source: "skill",
      skillName: "ci_watch",
    });

    expect(agentStore.stagePendingMemory).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-7",
      profileId: "profile-1",
      content: "the build is green",
      context: "from skill 'ci_watch'",
      source: "skill",
      skillName: "ci_watch",
    });
  });

  it("exposes exactly the optional namespaces the caller supplies", async () => {
    const { deps, profile } = await harness();
    const scheduling = mock<SchedulingService>();

    const withScheduling = await buildTurnService(deps, {
      userId: "user-7",
      profile,
      ...noNamespaces,
      scheduling,
    });
    expect(withScheduling.scheduling).toBe(scheduling);
    expect(withScheduling.pipelines).toBeUndefined();
    expect(withScheduling.coding).toBeUndefined();

    const pipelines = mock<PipelinesService>();
    const withPipelines = await buildTurnService(deps, {
      userId: "user-7",
      profile,
      ...noNamespaces,
      pipelines,
    });
    expect(withPipelines.pipelines).toBe(pipelines);
  });

  it("refuses a private profile's writes to what every profile reads, and keeps its reads", async () => {
    const { deps, agentStore, memory, profile } = await harness();
    const service = await buildTurnService(deps, {
      userId: "user-7",
      profile: { ...profile, private: true },
      ...noNamespaces,
    });

    const refusals = [
      await service.memory.stageRetain("a fact"),
      await service.memory.stageRetain("a fact", { source: "skill", skillName: "digest" }),
      await service.memory.retain("a fact"),
      await service.files.write("notes.md", "x"),
      await service.files.edit("notes.md", "x", "y"),
    ];
    for (const refusal of refusals) {
      expect(refusal._unsafeUnwrapErr()).toEqual({ kind: "private_profile" });
    }
    expect((await service.coreMemory.update("persona", "terse"))._unsafeUnwrapErr()).toEqual({
      code: "private_profile",
    });
    expect(agentStore.stagePendingMemory).not.toHaveBeenCalled();
    expect(agentStore.upsertCoreMemoryBlock).not.toHaveBeenCalled();
    expect(memory.retain).not.toHaveBeenCalled();
    expect(conversationFiles.write).not.toHaveBeenCalled();
    expect(conversationFiles.edit).not.toHaveBeenCalled();

    await service.memory.recall("tea");
    await service.files.read("notes.md");
    await service.coreMemory.get();
    expect(memory.recall).toHaveBeenCalledOnce();
    expect(conversationFiles.read).toHaveBeenCalledOnce();
    expect(agentStore.getCoreMemoryBlocks).toHaveBeenCalledOnce();
  });
});
