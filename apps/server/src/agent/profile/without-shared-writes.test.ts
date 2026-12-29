import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { expectDefined } from "../../test/assertions.js";
import { skillSpec } from "../../test/skill-drafts.js";
import type { Service } from "../service.js";
import { withoutSharedWrites } from "./without-shared-writes.js";

type CodingService = NonNullable<Service["coding"]>;

type SkillsService = NonNullable<Service["skills"]>;

function setup({ coding, skills }: { coding: CodingService | undefined; skills?: SkillsService }) {
  // A mock's spread holds only the methods set on it.
  const memory = mock<Service["memory"]>({ recall: vi.fn() });
  const files = mock<Service["files"]>({ read: vi.fn() });
  const coreMemory = mock<Service["coreMemory"]>({ get: vi.fn() });
  const service = withoutSharedWrites({
    memory,
    files,
    coreMemory,
    ...(coding !== undefined && { coding }),
    ...(skills !== undefined && { skills }),
  });
  return { service, memory, files, coreMemory };
}

describe("withoutSharedWrites", () => {
  it("refuses every write another profile would read", async () => {
    const { service, memory, files, coreMemory } = setup({ coding: undefined });

    for (const refusal of [
      await service.memory.retain("a fact"),
      await service.memory.stageRetain("a fact"),
      await service.files.write("notes.md", "x"),
      await service.files.edit("notes.md", "x", "y"),
    ]) {
      expect(refusal._unsafeUnwrapErr()).toEqual({ kind: "private_profile" });
    }
    expect((await service.coreMemory.update("persona", "terse"))._unsafeUnwrapErr()).toEqual({
      code: "private_profile",
    });
    expect(memory.retain).not.toHaveBeenCalled();
    expect(memory.stageRetain).not.toHaveBeenCalled();
    expect(files.write).not.toHaveBeenCalled();
    expect(files.edit).not.toHaveBeenCalled();
    expect(coreMemory.update).not.toHaveBeenCalled();
  });

  it("passes reads on", async () => {
    const { service, memory, files, coreMemory } = setup({ coding: undefined });

    await service.memory.recall("tea");
    await service.files.read("notes.md");
    await service.coreMemory.get();

    expect(memory.recall).toHaveBeenCalledOnce();
    expect(files.read).toHaveBeenCalledOnce();
    expect(coreMemory.get).toHaveBeenCalledOnce();
  });

  it("refuses to draft a skill, and passes a register on", async () => {
    const skills: SkillsService = { register: vi.fn(), draft: vi.fn() };
    const scoped = expectDefined(setup({ coding: undefined, skills }).service.skills, "skills");
    const request = { spec: skillSpec(), turnId: "t1", idempotencyKey: "k1" };

    expect((await scoped.draft(request))._unsafeUnwrapErr()).toEqual({ kind: "private_profile" });
    expect(skills.draft).not.toHaveBeenCalled();
    expect(scoped.register).toBe(skills.register);
  });

  it("refuses a coding task on the skills repo, and passes on others", async () => {
    const coding = mock<CodingService>();
    coding.delegate.mockResolvedValue({ taskId: "task-1", status: "queued" });
    const { delegate } = expectDefined(setup({ coding }).service.coding, "coding");

    expect(await delegate({ goal: "add a digest skill", repoName: "skills" })).toMatchObject({
      status: "rejected",
      reason: expect.stringContaining("a skill is offered in every profile"),
    });
    expect(coding.delegate).not.toHaveBeenCalled();

    const other = { goal: "fix the parser", repoName: "parser" };
    expect(await delegate(other)).toEqual({ taskId: "task-1", status: "queued" });
    expect(coding.delegate).toHaveBeenCalledExactlyOnceWith(other);
  });
});
