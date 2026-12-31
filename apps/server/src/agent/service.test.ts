import { ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { MemoryProvider } from "../memory/provider.js";
import { mockFilesService } from "../test/factories.js";
import type { Service, StageRetainOptions } from "./service.js";
import { createService } from "./service.js";
import type { ProfileMemoryScope } from "./store/schema.js";

const stubFiles: Service["files"] = mockFilesService();

const stubCoreMemory = mock<Service["coreMemory"]>();

const stubStage: Service["memory"]["stageRetain"] = async () => ok(undefined);

function mockMemory(): MemoryProvider {
  return {
    name: "mock",
    retain: vi.fn().mockResolvedValue(undefined),
    retainBatch: vi.fn().mockResolvedValue(undefined),
    recall: vi.fn().mockResolvedValue({ memories: [] }),
    reflect: vi.fn().mockResolvedValue({ answer: "" }),
  };
}

function workScope(): ProfileMemoryScope {
  return {
    compartments: ["work", "technical"],
    trust: ["first-party"],
  };
}

/** The user's registry: one open class and one restricted. */
const CLASSES = [
  { name: "open", restricted: false },
  { name: "sealed", restricted: true },
];

function serviceOver(memory: MemoryProvider, scope: ProfileMemoryScope | null) {
  return createService(
    memory,
    "user-123",
    [{ scope, speakerClass: null }],
    CLASSES,
    stubFiles,
    stubCoreMemory,
    stubStage,
  );
}

/** What the profile without a class may read under `CLASSES`. */
const ORIGIN_LEAVES = [
  { tags: ["origin:unclassed", "profile_class:open"], match: "any_strict" },
  { not: { tags: ["origin:under-repair", "profile_class:sealed"], match: "any" } },
];
const WORK_LEAVES = [
  { tags: ["compartment:work", "compartment:technical"], match: "any_strict" },
  { tags: ["trust:first-party"], match: "any_strict" },
];

describe.each(["recall", "reflect"] as const)("createService: %s", (via) => {
  it("filters by origin when the profile has no scope", async () => {
    const memory = mockMemory();

    await serviceOver(memory, null).memory[via]("query");

    expect(memory[via]).toHaveBeenCalledWith("user-123", "query", {
      tagGroups: [{ and: ORIGIN_LEAVES }],
    });
  });

  it("adds the scope's compartments and trust to the filter", async () => {
    const memory = mockMemory();

    await serviceOver(memory, workScope()).memory[via]("query");

    expect(memory[via]).toHaveBeenCalledWith("user-123", "query", {
      tagGroups: [{ and: [...WORK_LEAVES, ...ORIGIN_LEAVES] }],
    });
  });

  it.each([
    { caller: { tags: ["preference"], tagsMatch: "all" as const }, match: "all" },
    { caller: { tags: ["preference"] }, match: "any" },
  ])("ANDs a caller's tags onto the filter, matching $match", async ({ caller, match }) => {
    const memory = mockMemory();

    await serviceOver(memory, workScope()).memory[via]("query", caller);

    expect(memory[via]).toHaveBeenCalledWith("user-123", "query", {
      tagGroups: [{ and: [...WORK_LEAVES, ...ORIGIN_LEAVES, { tags: ["preference"], match }] }],
    });
  });

  it("ANDs a caller's tag groups onto the filter", async () => {
    const memory = mockMemory();
    const group = { not: { tags: ["network:opinion"], match: "any" as const } };

    await serviceOver(memory, null).memory[via]("query", { tagGroups: [group] });

    expect(memory[via]).toHaveBeenCalledWith("user-123", "query", {
      tagGroups: [{ and: [...ORIGIN_LEAVES, group] }],
    });
  });

  it("reads a caller's empty tag list as no filter of its own", async () => {
    const memory = mockMemory();

    await serviceOver(memory, null).memory[via]("query", { tags: [], tagsMatch: "all" });

    expect(memory[via]).toHaveBeenCalledWith("user-123", "query", {
      tagGroups: [{ and: ORIGIN_LEAVES }],
    });
  });

  it("passes a caller's other options and the provider's result through", async () => {
    const memory = mockMemory();
    const answer = { answer: "synthesized", memories: [] };
    memory[via] = vi.fn().mockResolvedValue(answer);
    const { signal } = new AbortController();
    const options = { signal, maxTokens: 500, budget: "high" as const };

    const result = await serviceOver(memory, null).memory[via]("query", options);

    expect(memory[via]).toHaveBeenCalledWith("user-123", "query", expect.objectContaining(options));
    expect(result).toBe(answer);
  });
});

describe("createService: retain", () => {
  it("passes a write through as given, whatever the profile may read", async () => {
    const memory = mockMemory();

    await serviceOver(memory, workScope()).memory.retain("a fact", {
      context: "hi",
      tags: ["custom"],
    });

    expect(memory.retain).toHaveBeenCalledWith("user-123", "a fact", {
      context: "hi",
      tags: ["custom"],
    });
  });
});

describe("createService — stageRetain", () => {
  it("delegates stageRetain to the injected closure with content and context", async () => {
    const memory = mockMemory();
    const stage = vi.fn().mockResolvedValue(undefined);
    const svc = createService(
      memory,
      "user-123",
      [{ scope: null, speakerClass: null }],
      [],
      stubFiles,
      stubCoreMemory,
      stage,
    );

    await svc.memory.stageRetain("a fact", { context: "from morning chat" });

    expect(stage).toHaveBeenCalledWith("a fact", { context: "from morning chat" });
  });

  it("stageRetain works with no opts", async () => {
    const memory = mockMemory();
    const stage = vi.fn().mockResolvedValue(undefined);
    const svc = createService(
      memory,
      "user-123",
      [{ scope: null, speakerClass: null }],
      [],
      stubFiles,
      stubCoreMemory,
      stage,
    );

    await svc.memory.stageRetain("a fact");

    expect(stage).toHaveBeenCalledWith("a fact");
  });

  it("stageRetain does not touch MemoryProvider", async () => {
    const memory = mockMemory();
    const stage = vi.fn().mockResolvedValue(undefined);
    const svc = createService(
      memory,
      "user-123",
      [{ scope: null, speakerClass: null }],
      [],
      stubFiles,
      stubCoreMemory,
      stage,
    );

    await svc.memory.stageRetain("a fact");

    expect(memory.retain).not.toHaveBeenCalled();
  });

  it("types a skill's staging options as naming the skill", () => {
    // @ts-expect-error — a skill's write names the skill
    const nameless: StageRetainOptions = { context: "x", source: "skill" };
    expect(nameless).toBeDefined();
  });
});
