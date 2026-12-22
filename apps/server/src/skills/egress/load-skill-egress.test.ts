import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SkillsRepo } from "../skill-files.js";
import { readSkillSource, type SkillSource } from "../skill-source.js";
import { skillEgressLoader } from "./load-skill-egress.js";

vi.mock("../skill-source.js", () => ({ readSkillSource: vi.fn() }));

const repo = mock<SkillsRepo>();
const read = vi.mocked(readSkillSource);

function source(network?: { allow: string[] }) {
  return ok({
    ...mock<SkillSource>(),
    manifest: { network, tier: "container" } as SkillSource["manifest"],
  });
}

beforeEach(() => {
  read.mockReset();
});

describe("skillEgressLoader", () => {
  it("reads each version's policy once", async () => {
    read.mockImplementation(async (_repo, _name, sha) => source({ allow: [`${sha}.test`] }));
    const load = skillEgressLoader(repo);

    expect(await load("a", "one")).toEqual({ allow: ["one.test"], tier: "container" });
    expect(await load("a", "two")).toEqual({ allow: ["two.test"], tier: "container" });
    expect(await load("a", "one")).toEqual({ allow: ["one.test"], tier: "container" });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("allows nothing to a skill with no network block", async () => {
    read.mockResolvedValue(source());
    expect(await skillEgressLoader(repo)("a", "one")).toEqual({ allow: [], tier: "container" });
  });

  it("throws for a version it cannot read, and reads it again", async () => {
    read.mockResolvedValueOnce(err({ kind: "commit_not_found" }));
    read.mockResolvedValueOnce(source({ allow: ["x.test"] }));
    const load = skillEgressLoader(repo);

    await expect(load("a", "one")).rejects.toThrow("a@one cannot be read: commit_not_found");
    expect(await load("a", "one")).toEqual({ allow: ["x.test"], tier: "container" });
  });
});
