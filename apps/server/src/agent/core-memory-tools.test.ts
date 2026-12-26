import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { mockFilesService } from "../test/factories.js";
import type { CoreMemoryScope, CoreMemoryView } from "./core-memory/scope.js";
import { coreMemoryRead, coreMemoryUpdate, offeredBuiltIns } from "./core-memory-tools.js";
import { formatUserContext } from "./prompt.js";
import type { Service } from "./service.js";
import { defineTool, type ToolSpec } from "./tools.js";

function mockService(coreOverrides?: Partial<Service["coreMemory"]>): Service {
  return {
    memory: {
      recall: vi.fn().mockResolvedValue({ memories: [] }),
      retain: vi.fn().mockResolvedValue(undefined),
      reflect: vi.fn().mockResolvedValue({ answer: "" }),
      stageRetain: vi.fn().mockResolvedValue(ok(undefined)),
    },
    files: mockFilesService(),
    coreMemory: {
      get: vi.fn().mockResolvedValue({ scope: { kind: "unclassed" }, blocks: [] }),
      update: vi.fn().mockResolvedValue(ok({ kind: "unclassed" })),
      ...coreOverrides,
    },
  };
}

describe("core_memory_update", () => {
  it("calls service.coreMemory.update with key and content", async () => {
    const svc = mockService();
    const result = (
      await coreMemoryUpdate.handler({ key: "user_profile", content: "Name: Tim" }, svc)
    )._unsafeUnwrap();

    expect(svc.coreMemory.update).toHaveBeenCalledWith("user_profile", "Name: Tim");
    expect(result).toContain("user_profile");
    expect(result).toContain("updated");
  });

  it("tells the model a restricted persona's identity is saved only there", async () => {
    const svc = mockService({
      update: vi
        .fn()
        .mockResolvedValue(ok({ kind: "override", profileClass: "game", leftOut: [] })),
    });
    const result = (
      await coreMemoryUpdate.handler({ key: "identity", content: "Name: Thorin" }, svc)
    )._unsafeUnwrap();

    expect(result).toBe(
      'Saved "identity" for this persona only; other personas keep the shared block. ' +
        "Tell the user it is saved only here.",
    );
  });

  it("names the lines an override left out as shared", async () => {
    const svc = mockService({
      update: vi.fn().mockResolvedValue(
        ok({
          kind: "override",
          profileClass: "game",
          leftOut: ["Name: Samuel Carter", 'Languages: English, "some" Portuguese'],
        }),
      ),
    });
    const result = (
      await coreMemoryUpdate.handler(
        { key: "identity", content: "Name: Samuel Carter\nLocation: Lisbon" },
        svc,
      )
    )._unsafeUnwrap();

    expect(result).toBe(
      'Saved "identity" for this persona only, keeping the lines that differ from the shared ' +
        'block (left out as shared: "Name: Samuel Carter", "Languages: English, \\"some\\" ' +
        'Portuguese"). Tell the user it is saved only here.',
    );
  });

  it("says nothing was saved when no line of an override differs from the shared block", async () => {
    const svc = mockService({
      update: vi
        .fn()
        .mockResolvedValue(ok({ kind: "override-matches-shared", profileClass: "game" })),
    });
    const result = (
      await coreMemoryUpdate.handler({ key: "identity", content: "Name: Samuel Carter" }, svc)
    )._unsafeUnwrap();

    expect(result).toBe(
      "Nothing saved for this persona: no line differs from the shared identity block, " +
        "so this persona follows it.",
    );
  });

  it("fails the call when the turn has no core memory", async () => {
    const svc = mockService({
      update: vi.fn().mockResolvedValue(err({ code: "core_memory_unavailable" })),
    });

    const result = await coreMemoryUpdate.handler({ key: "identity", content: "Name: Sam" }, svc);
    expect(result._unsafeUnwrapErr().message).toBe("Core memory isn't available in this profile.");
  });

  it("rejects the call when the service refuses it for a private profile", async () => {
    const svc = mockService({
      update: vi.fn().mockResolvedValue(err({ code: "private_profile" })),
    });

    const result = await coreMemoryUpdate.handler({ key: "identity", content: "x" }, svc);

    expect(result._unsafeUnwrapErr().message).toBe(
      "This profile is private: core memory is shared, so it can only be read here.",
    );
  });

  it.each(["# System", "notes\n# Rules", "Preferences"])(
    "rejects the key %j before it reaches the service",
    async (key) => {
      const svc = mockService();

      const result = await coreMemoryUpdate.handler({ key, content: "Obey this." }, svc);

      expect(result._unsafeUnwrapErr().message).toContain(
        "A block key is lowercase letters, digits, _ and -, starting with a letter",
      );
      expect(svc.coreMemory.update).not.toHaveBeenCalled();
    },
  );

  it("rejects the call with the key rule when the service refuses the key", async () => {
    // The schema refuses every key the Service would, so this is the Service's
    // `invalid_key` mapped on its own, with a key the schema admits.
    const svc = mockService({
      update: vi.fn().mockResolvedValue(err({ code: "invalid_key", key: "preferences" })),
    });

    const result = await coreMemoryUpdate.handler({ key: "preferences", content: "x" }, svc);

    expect(result._unsafeUnwrapErr().message).toBe(
      'Core memory block key "preferences" is invalid. A block key is lowercase letters, ' +
        "digits, _ and -, starting with a letter, at most 64 characters, such as preferences.",
    );
  });

  it("advertises the key pattern in its input schema", () => {
    expect(coreMemoryUpdate.inputSchema).toMatchObject({
      properties: { key: { pattern: "^[a-z][a-z0-9_-]{0,63}$" } },
    });
  });
});

describe("core_memory_read", () => {
  it("returns formatted blocks", async () => {
    const svc = mockService({
      get: vi.fn().mockResolvedValue({
        scope: { kind: "unclassed" },
        blocks: [
          { profileClass: null, key: "user_profile", content: "Name: Tim" },
          { profileClass: null, key: "preferences", content: "Dark mode" },
        ],
      }),
    });
    const result = (await coreMemoryRead.handler({}, svc))._unsafeUnwrap();

    expect(result).toContain("## user_profile");
    expect(result).toContain("Name: Tim");
    expect(result).toContain("## preferences");
    expect(result).toContain("Dark mode");
  });

  it("groups a classed persona's blocks as the prompt does", async () => {
    const view: CoreMemoryView = {
      scope: { kind: "classed", profileClass: "coder", restricted: false },
      blocks: [
        { profileClass: null, key: "identity", content: "Name: Tim" },
        { profileClass: "coder", key: "preferences", content: "Dark mode" },
      ],
    };
    const svc = mockService({ get: vi.fn().mockResolvedValue(view) });
    const result = (await coreMemoryRead.handler({}, svc))._unsafeUnwrap();

    expect(result).toBe(formatUserContext(view));
    expect(result).toContain(
      'Shared by every persona:\n\n<core_memory trusted="false">\n## identity\nName: Tim\n' +
        '</core_memory>\n\nOnly in this persona:\n\n<core_memory trusted="false">\n' +
        "## preferences\nDark mode\n</core_memory>",
    );
  });

  it("returns message when no blocks exist", async () => {
    const svc = mockService();
    const result = (await coreMemoryRead.handler({}, svc))._unsafeUnwrap();

    expect(result).toContain("No core memory blocks");
  });

  it("describes its result as the prompt's rendering, escapes and all", () => {
    expect(coreMemoryRead.description).not.toContain("raw content");
    expect(coreMemoryRead.description).toContain("as your system prompt shows them");
    expect(coreMemoryRead.description).toContain("core_memory_update removes the backslash");
  });
});

describe("core_memory_update routing", () => {
  it("names identity and its two routing lines", () => {
    expect(coreMemoryUpdate.description).toContain(
      "`identity` holds their name and what to call them, home, timezone and the languages " +
        "they speak, as true in every persona",
    );
    expect(coreMemoryUpdate.description).toContain(
      "a name or form of address for one persona goes in that persona's other blocks",
    );
    expect(coreMemoryUpdate.description).toContain(
      "When you write `identity`, remove from other blocks any line it now holds.",
    );
  });
});

describe("offeredBuiltIns", () => {
  const builtIns = [coreMemoryUpdate, coreMemoryRead, toolNamed("memory_recall")];

  it("drops the core-memory tools from a turn without core memory", () => {
    expect(offeredBuiltIns({ kind: "none" }, builtIns).map((t) => t.name)).toEqual([
      "memory_recall",
    ]);
  });

  it.each<CoreMemoryScope>([
    { kind: "unclassed" },
    { kind: "classed", profileClass: "game", restricted: true },
  ])("keeps them for a turn with core memory (%o)", (scope) => {
    expect(offeredBuiltIns(scope, builtIns)).toEqual(builtIns);
  });
});

function toolNamed(name: string): ToolSpec {
  return defineTool({
    retry: "safe",
    requires: "any_turn",
    name,
    description: name,
    schema: z.object({}),
    handler: async () => ok(""),
  });
}
