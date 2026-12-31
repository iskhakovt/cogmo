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
import { passesFilter } from "../test/hindsight-model.js";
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
  speaker: { kind: "turn", userMessageId: "message-1" },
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
            { not: { tags: ["origin:under-repair", "profile_class:intimate"], match: "any" } },
          ],
        },
      ],
    });
  });

  const granted = {
    compartments: ["personal"],
    trust: ["first-party" as const],
    profileClasses: ["intimate"],
  };

  it.each([
    // The class was removed and made again since the turn loaded its profile.
    { change: "lost a grant", before: granted, after: null },
    // The turn's tools were chosen before the grant.
    { change: "gained a grant", before: null, after: granted },
  ])("reads only what a profile that $change may read before and after", async (row) => {
    const { deps, agentStore, memory, profile } = await harness();
    vi.mocked(agentStore.getProfile).mockResolvedValue({ ...profile, memoryScope: row.after });

    const service = await buildTurnService(deps, {
      userId: "user-7",
      profile: { ...profile, memoryScope: row.before },
      ...noNamespaces,
    });
    await service.memory.recall("query");

    const filter = expectDefined(
      vi.mocked(memory.recall).mock.calls[0]?.[2],
      "the recall's options",
    );
    const labels = ["compartment:personal", "trust:first-party"];
    expect(passesFilter(filter, [...labels, "profile_class:intimate"])).toBe(false);
    expect(passesFilter(filter, [...labels, "profile_class:general"])).toBe(false);
  });

  it.each([
    { turn: "of its own class", origin: { kind: "class", name: "intimate" }, reads: true },
    // The profile took the class while the turn ran.
    { turn: "begun without a class", origin: { kind: "unclassed" }, reads: false },
  ] as const)("reads a restricted class in a turn $turn: $reads", async ({ origin, reads }) => {
    const { deps, agentStore, memory, profile } = await harness();
    const current = { ...profile, profileClass: "intimate" };
    vi.mocked(agentStore.getProfile).mockResolvedValue(current);
    vi.mocked(agentStore.getTurnOriginByMessage).mockResolvedValue(origin);

    const service = await buildTurnService(deps, {
      userId: "user-7",
      profile: current,
      ...noNamespaces,
    });
    await service.memory.recall("query");

    const [, , filter] = expectDefined(vi.mocked(memory.recall).mock.calls[0], "the recall");
    expect(passesFilter(expectDefined(filter, "options"), ["profile_class:intimate"])).toBe(reads);
    expect(passesFilter(expectDefined(filter, "options"), ["profile_class:general"])).toBe(true);
    expect(agentStore.getTurnOriginByMessage).toHaveBeenCalledWith(FAKE_TX, "message-1");
  });

  it.each([
    { run: "its profile's class", before: "general", after: "general", origin: "class" },
    { run: "none, without a class", before: null, after: null, origin: "unclassed" },
    { run: "unknown, when the class changed", before: "general", after: null, origin: "unknown" },
  ])("stages a run's origin as $run", async ({ before, after, origin }) => {
    const { deps, agentStore, profile } = await harness();
    vi.mocked(agentStore.getProfile).mockResolvedValue({ ...profile, profileClass: after });

    const service = await buildTurnService(deps, {
      userId: "user-7",
      profile: { ...profile, profileClass: before },
      ...noNamespaces,
      conversationId: null,
      speaker: { kind: "run" },
    });
    await service.memory.stageRetain("a fact");

    const [, row] = expectDefined(
      vi.mocked(agentStore.stagePendingMemory).mock.calls[0],
      "the staged row",
    );
    expect(row.origin.kind).toBe(origin);
    expect(agentStore.getTurnOriginByMessage).not.toHaveBeenCalled();
  });

  it("stages a run's origin as unknown when the class changes before the write, and keeps a turn's", async () => {
    for (const [speaker, origin] of [
      [{ kind: "run" }, { kind: "unknown" }],
      [{ kind: "turn", userMessageId: "message-1" }, { kind: "unclassed" }],
    ] as const) {
      const { deps, agentStore, profile } = await harness();
      const begun = { ...profile, profileClass: null };
      vi.mocked(agentStore.getProfile).mockResolvedValue(begun);
      vi.mocked(agentStore.getTurnOriginByMessage).mockResolvedValue({ kind: "unclassed" });
      const service = await buildTurnService(deps, {
        userId: "user-7",
        profile: begun,
        ...noNamespaces,
        speaker,
      });
      vi.mocked(agentStore.getProfile).mockResolvedValue({ ...profile, profileClass: "intimate" });

      await service.memory.stageRetain("a fact");

      const [, row] = expectDefined(
        vi.mocked(agentStore.stagePendingMemory).mock.calls[0],
        "the staged row",
      );
      expect(row.origin).toEqual(origin);
    }
  });

  it("reads what a grant admits once the turn loaded it", async () => {
    const { deps, agentStore, memory, profile } = await harness();
    const current = { ...profile, memoryScope: granted };
    vi.mocked(agentStore.getProfile).mockResolvedValue(current);

    const service = await buildTurnService(deps, {
      userId: "user-7",
      profile: current,
      ...noNamespaces,
    });
    await service.memory.recall("query");

    const filter = expectDefined(
      vi.mocked(memory.recall).mock.calls[0]?.[2],
      "the recall's options",
    );
    const labels = ["compartment:personal", "trust:first-party"];
    expect(passesFilter(filter, [...labels, "profile_class:intimate"])).toBe(true);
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

  it("stages live retains with the speaking profile's id and the turn's origin, not the class it has now", async () => {
    const { deps, agentStore, profile } = await harness();
    const origin = { kind: "class", name: "intimate" } as const;
    vi.mocked(agentStore.getTurnOriginByMessage).mockResolvedValue(origin);

    const service = await buildTurnService(deps, { userId: "user-7", profile, ...noNamespaces });
    await service.memory.stageRetain("likes tea", { context: "chat" });

    expect(agentStore.stagePendingMemory).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-7",
      profileId: "profile-1",
      origin: { kind: "class", name: "intimate" },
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
      origin: { kind: "unclassed" },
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
